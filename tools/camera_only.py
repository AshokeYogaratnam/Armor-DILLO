#!/usr/bin/env python3
"""Camera-only bring-up for Armor-DILLO: no motor, no controller, no dashboard.

Put this in the repo as tools/camera_only.py (anywhere under the repo works) and run it
with the project venv:

  .venv/bin/python tools/camera_only.py live   [--show]
  .venv/bin/python tools/camera_only.py record clips/drop1.avi --seconds 10 [--show]
  .venv/bin/python tools/camera_only.py replay clips/drop1.avi [--show] [--speed 0.5]
  .venv/bin/python tools/camera_only.py live --web            # watch from a laptop browser

live    runs the real Vision thread (camera + health + impact + dust), always armed.
record  saves exactly what the detectors see (320x240 gray) plus a .csv of capture times.
replay  runs the detectors offline on a recorded clip, so you can tune without redoing
        the physical test. Any phone video works too (no .csv -> frame index / video fps).

Common options:
  --show                              preview window (needs a screen on the Pi)
  --web [PORT]                        preview in a browser instead, default port 8001:
                                      open http://<pi>:PORT from any machine on the network
  --set impact.diff_threshold=20      override any config value (repeatable)
  --close-time 1.2                    pretend motion.close_time_s is 1.2 s, so the TTC
                                      threshold = 1.2 + impact.ttc_margin_s (otherwise the
                                      1.5 s fallback is used because calibrate hasn't run)
  --config path/to/config.yaml        default: $SHIELD_CONFIG or the repo's config.yaml

Only one process can own the camera at a time: stop the shield service first
(`sudo systemctl stop shield`) if you've enabled it.
"""
import argparse
import math
import os
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import cv2
import numpy as np
import yaml

HERE = Path(__file__).resolve().parent
REPO = next((p for p in [HERE, *HERE.parents] if (p / "config.yaml").exists()), None)
if REPO is None:
    sys.exit("can't find the repo (no config.yaml above this script)")
sys.path.insert(0, str(REPO))

from shield.vision import Camera, DustDetector, ImpactDetector, Vision  # noqa: E402

FONT = cv2.FONT_HERSHEY_SIMPLEX


# ---- config -------------------------------------------------------------------------------

def load_cfg(path):
    def ns(d):
        return SimpleNamespace(**{k: ns(v) if isinstance(v, dict) else v for k, v in d.items()})
    with open(path) as f:
        return ns(yaml.safe_load(f))


def apply_overrides(cfg, sets, close_time):
    if close_time:
        cfg.motion.close_time_s = close_time
    for item in sets or []:
        key, _, val = item.partition("=")
        *parts, leaf = key.strip().split(".")
        obj = cfg
        for p in parts:
            obj = getattr(obj, p)
        getattr(obj, leaf)  # a typo raises here instead of silently adding a key
        setattr(obj, leaf, yaml.safe_load(val))


# ---- display helpers ----------------------------------------------------------------------

def fmt_ttc(ttc):
    return "  inf" if math.isinf(ttc) else f"{ttc:5.2f}"


def overlay(gray, det, dust):
    img = cv2.cvtColor(cv2.resize(gray, None, fx=2, fy=2), cv2.COLOR_GRAY2BGR)
    if det.box:
        x, y, w, h = (v * 2 for v in det.box)
        color = {"critical": (0, 0, 255), "warning": (0, 200, 255)}.get(det.level, (0, 255, 0))
        cv2.rectangle(img, (x, y), (x + w, y + h), color, 2)
    cv2.putText(img, f"impact {det.level}  ttc {fmt_ttc(det.ttc).strip()}  pts {det.points}",
                (6, 16), FONT, 0.5, (255, 255, 255), 1)
    cv2.putText(img, f"dust {dust.level}  sev {dust.severity:.2f}  "
                f"c {dust.contrast:.2f} h {dust.haze:.2f} p {dust.particles:.2f}",
                (6, 34), FONT, 0.5, (255, 255, 255), 1)
    return img


# ---- preview: an OpenCV window and/or a browser page --------------------------------------

PAGE = b"""<!doctype html><html><head><meta charset="utf-8"><title>Armor-DILLO camera</title>
<style>body{margin:0;background:#0a0c0e;color:#e6eaee;font:12px ui-monospace,Consolas,monospace;
display:flex;flex-direction:column;align-items:center;gap:10px;padding:16px}
h1{font-size:12px;letter-spacing:.2em;margin:0}img{width:min(96vw,960px);image-rendering:pixelated;
border:1px solid #2f363d;background:#000}span{color:#7d8791}b{padding:0 6px}</style></head><body>
<h1>ARMOR/DILLO &middot; CAMERA ONLY</h1><img src="/stream">
<div><span>box:</span><b style="color:#0f0">tracking</b><b style="color:#ffc800">warning</b>
<b style="color:#f33">critical</b><span>&middot; refresh if the feed stops</span></div>
</body></html>"""


class WebPreview:
    """MJPEG preview on http://0.0.0.0:PORT. No login: only use it on a network you trust."""

    def __init__(self, port):
        self.jpg, self.cond = None, threading.Condition()
        preview = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path.startswith("/stream"):
                    self.send_response(200)
                    self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
                    self.send_header("Cache-Control", "no-cache")
                    self.end_headers()
                    last = None
                    try:
                        while True:
                            with preview.cond:
                                preview.cond.wait_for(lambda: preview.jpg is not last, timeout=2)
                                jpg = last = preview.jpg
                            if jpg is None:
                                continue
                            self.wfile.write(b"--frame\r\nContent-Type: image/jpeg\r\n"
                                             b"Content-Length: " + str(len(jpg)).encode()
                                             + b"\r\n\r\n" + jpg + b"\r\n")
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                elif self.path in ("/", "/index.html"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html")
                    self.end_headers()
                    self.wfile.write(PAGE)
                else:
                    self.send_error(404)

        self.server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        host = socket.gethostname()
        print(f"browser preview: http://{host}.local:{port}  or  http://{local_ip()}:{port}")

    def update(self, img):
        ok, jpg = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 75])
        if ok:
            with self.cond:
                self.jpg = jpg.tobytes()
                self.cond.notify_all()

    def close(self):
        self.server.shutdown()


def local_ip():
    """This machine's LAN address (a UDP connect sends nothing)."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            return s.getsockname()[0]
    except OSError:
        return "<pi-ip>"


class Preview:
    """Sends each frame to the window (--show) and/or the browser (--web)."""

    def __init__(self, title, show, web_port):
        self.title, self.show = title, show
        self.web = WebPreview(web_port) if web_port else None

    @property
    def on(self):
        return self.show or self.web is not None

    def frame(self, img, wait_ms=1) -> bool:
        """Show one frame. False = the user pressed q in the window."""
        if self.web:
            self.web.update(img)
        if self.show:
            cv2.imshow(self.title, img)
            return cv2.waitKey(wait_ms) & 0xFF != ord("q")
        if wait_ms > 1:
            time.sleep(wait_ms / 1000)
        return True

    def close(self):
        if self.web:
            self.web.close()
        if self.show:
            cv2.destroyAllWindows()


# ---- live ---------------------------------------------------------------------------------

def run_live(cfg, show, web):
    pv = Preview("camera_only live", show, web)
    v = Vision(cfg)
    v.arm(True)
    print("armed. First ~2 s: learning background and clear-air baseline, keep the view still.")
    print("Press Ctrl-C to stop" + (" (or q in the window)." if show else "."))
    shown = None
    last_levels, last_print = ("none", "none"), 0.0
    try:
        while True:
            time.sleep(0.03 if pv.on else 0.05)
            det, dust = v.detection, v.dust
            levels = (det.level, dust.level)
            now = time.monotonic()
            if levels != last_levels or now - last_print >= 1.0:
                flag = "!!" if levels != last_levels else "  "
                print(f"{flag} fps {v.fps:5.1f} proc {v.process_ms:4.1f} ms "
                      f"health [{v.camera_problem() or 'ok'}] | "
                      f"impact {det.level:8s} ttc {fmt_ttc(det.ttc)} pts {det.points:2d} "
                      f"area {det.area:5d} | dust {dust.level:7s} sev {dust.severity:.2f} "
                      f"(c {dust.contrast:.2f} h {dust.haze:.2f} p {dust.particles:.2f})")
                last_levels, last_print = levels, now
            frame = v.frame
            if pv.on and frame is not None and frame is not shown:
                shown = frame
                if not pv.frame(overlay(frame, det, dust)):
                    break
    except KeyboardInterrupt:
        pass
    finally:
        v.stop()
        pv.close()


# ---- record -------------------------------------------------------------------------------

def run_record(cfg, out, seconds, show, web):
    pv = Preview("camera_only record", show, web)
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    cam = Camera(cfg)
    writer = cv2.VideoWriter(str(out), cv2.VideoWriter_fourcc(*"MJPG"), cfg.camera.fps,
                             (cam.width, cam.height))
    stamps = []
    t_end = time.monotonic() + seconds if seconds else None
    print(f"recording {cam.width}x{cam.height} to {out} "
          + (f"for {seconds} s" if seconds else "until Ctrl-C"))
    try:
        while t_end is None or time.monotonic() < t_end:
            gray, t = cam.read()
            writer.write(cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR))
            stamps.append(t)
            if pv.on and not pv.frame(cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR)):
                break
    except KeyboardInterrupt:
        pass
    finally:
        cam.close()
        writer.release()
        pv.close()
        if stamps:
            np.savetxt(out.with_suffix(".csv"), stamps, fmt="%.6f")
            span = stamps[-1] - stamps[0]
            print(f"saved {len(stamps)} frames, {len(stamps) / span:.1f} fps measured"
                  if span > 0 else f"saved {len(stamps)} frames")


# ---- replay -------------------------------------------------------------------------------

def run_replay(cfg, path, show, speed, web):
    pv = Preview("camera_only replay", show, web)
    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        sys.exit(f"can't open {path}")
    vid_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    side = Path(path).with_suffix(".csv")
    stamps = np.loadtxt(side) if side.exists() else None
    print(f"{path}: video {vid_fps:.1f} fps, timestamps from "
          + (f"{side.name}" if stamps is not None else "frame index"))
    size = (cfg.camera.width, cfg.camera.height)
    impact, dust = ImpactDetector(cfg), DustDetector(cfg)
    print(f"TTC critical threshold: {impact.threshold:.2f} s")
    try:
        _replay_loop(cfg, cap, stamps, vid_fps, size, impact, dust, pv, speed, side)
    except KeyboardInterrupt:
        pass
    finally:
        pv.close()


def _replay_loop(cfg, cap, stamps, vid_fps, size, impact, dust, pv, speed, side):
    last = ("none", "none")
    first_crit = None
    min_ttc, max_sev, i = math.inf, 0.0, 0
    t_first = None
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        if gray.shape[::-1] != size:
            gray = cv2.resize(gray, size, interpolation=cv2.INTER_AREA)
        t = float(stamps[i]) if stamps is not None and i < len(stamps) else i / vid_fps
        if i == 0:  # same as Vision does when it arms
            impact.reset(t)
            dust.reset(t)
            t_first = t
        det, dr = impact.update(gray, t), dust.update(gray, t)
        min_ttc, max_sev = min(min_ttc, det.ttc), max(max_sev, dr.severity)
        if det.level == "critical" and first_crit is None:
            first_crit = (i, t - t_first, det.ttc)
        if (det.level, dr.level) != last:
            print(f"frame {i:5d}  t {t - t_first:6.2f}s  impact {det.level:8s} "
                  f"ttc {fmt_ttc(det.ttc)} pts {det.points:2d}  dust {dr.level:7s} "
                  f"sev {dr.severity:.2f}")
            last = (det.level, dr.level)
        if pv.on and not pv.frame(overlay(gray, det, dr), max(1, int(1000 / vid_fps / speed))):
            break
        i += 1
    print(f"\n{i} frames. min TTC seen {fmt_ttc(min_ttc).strip()} s, "
          f"max dust severity {max_sev:.2f}")
    if first_crit:
        print(f"first CRITICAL at frame {first_crit[0]} (t {first_crit[1]:.2f} s, "
              f"ttc {first_crit[2]:.2f} s)")
    else:
        print("never reached CRITICAL")


# ---- main ---------------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    # Common options live on a parent parser attached to each mode, so they go AFTER the
    # mode name: `camera_only.py live --show`.
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--config",
                        default=os.environ.get("SHIELD_CONFIG", str(REPO / "config.yaml")))
    common.add_argument("--set", action="append", metavar="KEY=VALUE")
    common.add_argument("--close-time", type=float, metavar="S")
    common.add_argument("--show", action="store_true", help="live preview window with overlay")
    common.add_argument("--web", type=int, nargs="?", const=8001, metavar="PORT",
                        help="browser preview at http://<pi>:PORT (default 8001)")
    sub = ap.add_subparsers(dest="mode", required=True)
    sub.add_parser("live", parents=[common])
    rec = sub.add_parser("record", parents=[common])
    rec.add_argument("out")
    rec.add_argument("--seconds", type=float, default=0)
    rep = sub.add_parser("replay", parents=[common])
    rep.add_argument("video")
    rep.add_argument("--speed", type=float, default=1.0)
    a = ap.parse_args()

    cfg = load_cfg(a.config)
    apply_overrides(cfg, a.set, a.close_time)
    if a.mode == "live":
        run_live(cfg, a.show, a.web)
    elif a.mode == "record":
        run_record(cfg, a.out, a.seconds, a.show, a.web)
    else:
        run_replay(cfg, a.video, a.show, a.speed, a.web)


if __name__ == "__main__":
    main()