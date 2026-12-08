"""Better Maps link helper: downloads a TikTok/Instagram video so the map page can locate it.

Listens only on this PC (127.0.0.1). Start it with start-helper.bat and leave the window open.
"""
import glob
import json
import mimetypes
import os
import shutil
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote, urlparse

import yt_dlp

PORT = 8765
# Pages allowed to use the helper. "null" = index.html opened as a file.
# When the website is online, add its address here, e.g. "https://yourname.github.io".
ALLOWED_ORIGINS = {"null", "https://arhqzs.github.io"}
ALLOWED_SITES = ("tiktok.com", "instagram.com")
# Instagram posts that need a login: set COOKIES_BROWSER=firefox (Chrome's cookies are locked on Windows).
COOKIES_BROWSER = os.environ.get("COOKIES_BROWSER")


def origin_ok(origin):
    origin = origin or ""
    return origin in ALLOWED_ORIGINS or origin.startswith(("http://localhost:", "http://127.0.0.1:"))


def allowed_url(url):
    p = urlparse(url)
    host = (p.hostname or "").lower()
    return p.scheme in ("http", "https") and any(host == s or host.endswith("." + s) for s in ALLOWED_SITES)


assert allowed_url("https://www.tiktok.com/@a/video/1") and allowed_url("https://vm.tiktok.com/x")
assert allowed_url("https://www.instagram.com/reel/abc/")
assert not allowed_url("https://eviltiktok.com/x") and not allowed_url("file:///C:/secret")
assert origin_ok("null") and origin_ok("http://localhost:5500") and not origin_ok("https://evil.example")


def download(url, folder):
    opts = {
        "format": "b[ext=mp4]/b",  # single file with audio+video, so no ffmpeg needed
        "outtmpl": os.path.join(folder, "video.%(ext)s"),
        "noplaylist": True,
        "quiet": True,
        "no_color": True,
        "max_filesize": 300 * 2**20,
    }
    if COOKIES_BROWSER:
        opts["cookiesfrombrowser"] = (COOKIES_BROWSER,)
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
    files = glob.glob(os.path.join(folder, "video.*"))
    if not files:
        raise RuntimeError("no video found at that link")
    parts = [info.get("description") or info.get("title"), info.get("location")]
    return files[0], " ".join(p for p in parts if isinstance(p, str))


class Handler(BaseHTTPRequestHandler):
    def send_cors(self):
        self.send_header("Access-Control-Allow-Origin", self.headers["Origin"])
        self.send_header("Access-Control-Allow-Methods", "POST")
        self.send_header("Access-Control-Allow-Headers", "content-type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Expose-Headers", "x-caption")
        self.send_header("Vary", "Origin")

    def fail(self, code, msg):
        body = msg.encode()
        self.send_response(code)
        self.send_cors()
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        if not origin_ok(self.headers.get("Origin")):
            return self.send_error(403)
        self.send_response(204)
        self.send_cors()
        self.end_headers()

    def do_POST(self):
        if self.path != "/fetch" or not origin_ok(self.headers.get("Origin")):
            return self.send_error(403)
        try:
            length = min(int(self.headers.get("Content-Length", 0)), 10_000)
            url = json.loads(self.rfile.read(length))["url"].strip()
        except (ValueError, KeyError, TypeError, AttributeError):
            return self.fail(400, 'Send JSON like {"url": "https://..."}')
        if not allowed_url(url):
            return self.fail(400, "Only TikTok and Instagram links are supported")
        with tempfile.TemporaryDirectory() as tmp:
            try:
                path, caption = download(url, tmp)
            except Exception as e:  # yt-dlp raises many types; all mean "couldn't get it"
                return self.fail(502, f"Download failed: {str(e).removeprefix('ERROR: ')}")
            self.send_response(200)
            self.send_cors()
            self.send_header("Content-Type", mimetypes.guess_type(path)[0] or "video/mp4")
            self.send_header("Content-Length", str(os.path.getsize(path)))
            self.send_header("X-Caption", quote(caption[:2000]))
            self.end_headers()
            with open(path, "rb") as f:
                shutil.copyfileobj(f, self.wfile)


if __name__ == "__main__":
    print(f"Better Maps link helper running on http://127.0.0.1:{PORT} - leave this window open.")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
