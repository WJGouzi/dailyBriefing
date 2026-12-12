#!/usr/bin/env python3
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import re
from datetime import datetime, timezone, timedelta

BASE = Path(__file__).resolve().parent
PUSH_SETTINGS_FILE = BASE / "push-settings.json"
TIME_RE = re.compile(r"^(?:[01]\d|2[0-3]):[0-5]\d$")
DEFAULT_PUSH_SETTINGS = {
    "version": 2,
    "mode": "daily",
    "days": [1, 2, 3, 4, 5, 6, 0],
    "times": ["07:30"],
    "skipHolidays": True,
}


def normalize_push_settings(raw):
    if not isinstance(raw, dict):
        return dict(DEFAULT_PUSH_SETTINGS)
    mode = raw.get("mode")
    if mode == "weekdays":
        mode = "workdays"
    if mode not in ("daily", "workdays", "custom"):
        mode = "daily"
    times_raw = raw.get("times") if isinstance(raw.get("times"), list) else []
    times = sorted({str(t).strip() for t in times_raw if TIME_RE.match(str(t).strip())})[:6]
    if not times:
        times = ["07:30"]
    if mode == "daily":
        days = [1, 2, 3, 4, 5, 6, 0]
        skip_holidays = False
    elif mode == "workdays":
        days = [1, 2, 3, 4, 5]
        skip_holidays = True
    else:
        days_raw = raw.get("days") if isinstance(raw.get("days"), list) else []
        valid_days = []
        for d in [1, 2, 3, 4, 5, 6, 0]:
            if d in days_raw or str(d) in days_raw:
                valid_days.append(d)
        days = valid_days if valid_days else [1, 2, 3, 4, 5]
        skip_holidays = bool(raw.get("skipHolidays", False))
    tz_cn = timezone(timedelta(hours=8))
    updated_at = raw.get("updatedAt") or datetime.now(tz_cn).isoformat(timespec="seconds")
    return {
        "version": 2,
        "mode": mode,
        "days": days,
        "times": times,
        "skipHolidays": skip_holidays,
        "updatedAt": str(updated_at),
    }


def read_push_settings():
    if not PUSH_SETTINGS_FILE.exists():
        return dict(DEFAULT_PUSH_SETTINGS)
    try:
        return normalize_push_settings(json.loads(PUSH_SETTINGS_FILE.read_text(encoding="utf-8")))
    except Exception:
        return dict(DEFAULT_PUSH_SETTINGS)


class BriefingHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE, **kwargs)

    def _send_json(self, code, obj):
        body = (json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.partition("?")[0]
        if path == "/api/push-settings":
            self._send_json(200, read_push_settings())
            return
        super().do_GET()

    def do_POST(self):
        path = self.path.partition("?")[0]
        if path != "/api/push-settings":
            self.send_error(404, "Not Found")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 16384:
                self._send_json(400, {"error": "Invalid payload size"})
                return
            raw = json.loads(self.rfile.read(length).decode("utf-8"))
            tz_cn = timezone(timedelta(hours=8))
            raw["updatedAt"] = datetime.now(tz_cn).isoformat(timespec="seconds")
            settings = normalize_push_settings(raw)
            tmp = PUSH_SETTINGS_FILE.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(settings, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            tmp.replace(PUSH_SETTINGS_FILE)
            self._send_json(200, settings)
        except Exception as exc:
            self._send_json(400, {"error": str(exc)})

    def send_head(self):
        if self.path.partition("?")[0] == "/" or self.path == "/index.html?":
            self.path = "/web.html"
        return super().send_head()

    def send_response(self, code, message=None):
        super().send_response(code, message)
        if code not in (200, 304):
            return
        path = self.path.partition("?")[0]
        if path.startswith("/web-assets/"):
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        elif path.endswith(".html"):
            self.send_header("Cache-Control", "no-cache")


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 9201), BriefingHandler).serve_forever()
