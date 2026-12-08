"""Better Maps helper: downloads TikTok/Instagram videos and asks Claude (logged in on this PC) where a video was filmed.

Listens only on this PC (127.0.0.1). Start it with start-helper.bat and leave the window open.
"""
import base64
import glob
import json
import mimetypes
import os
import shutil
import subprocess
import tempfile
import urllib.request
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


RESULT_PROPS = {"place": {"type": "string"}, "lat": {"type": "number"}, "lon": {"type": "number"},
                "confidence": {"type": "string", "enum": ["high", "medium", "low", "none"]}, "why": {"type": "string"}}
SEARCH_SCHEMA = json.dumps({
    "type": "object", "additionalProperties": False, "required": [*RESULT_PROPS, "candidates"],
    "properties": {**RESULT_PROPS, "candidates": {"type": "array", "items": {
        "type": "object", "additionalProperties": False, "required": ["name", "address", "photo_urls"],
        "properties": {"name": {"type": "string"}, "address": {"type": "string"},
                       "photo_urls": {"type": "array", "items": {"type": "string"}}}}}},
})
COMPARE_SCHEMA = json.dumps({
    "type": "object", "additionalProperties": False, "required": [*RESULT_PROPS, "matched_photos"],
    "properties": {**RESULT_PROPS, "matched_photos": {"type": "array", "items": {"type": "string"}}},
})
WEB_TOOLS = "Read,WebSearch,WebFetch"
IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}


def find_claude():
    # The Claude desktop app keeps Claude Code in a versioned folder that changes on every update.
    hits = glob.glob(os.path.join(os.environ.get("LOCALAPPDATA", ""), "Claude-Data", "*", "claude-code", "*", "*", "claude.exe"))
    return shutil.which("claude") or max(hits, key=os.path.getmtime, default=None)


def ask_claude(exe, folder, prompt, schema):
    out = subprocess.run(
        [exe, "-p", prompt, "--tools", WEB_TOOLS, "--allowedTools", WEB_TOOLS, "--output-format", "json",
         "--no-session-persistence", "--json-schema", schema],
        cwd=folder, capture_output=True, text=True, encoding="utf-8", timeout=300)
    try:
        result = json.loads(out.stdout)
    except ValueError:
        raise RuntimeError(out.stderr.strip() or "Claude gave no answer")
    if result.get("is_error"):
        msg = str(result.get("result", ""))
        if "login" in msg.lower():
            msg = "Claude isn't logged in on this PC yet. Run login-claude.bat once, then try again."
        raise RuntimeError(msg)
    return result.get("structured_output") or json.loads(result["result"])


def download_photo(url, path_no_ext):
    """Save an https image (max 5 MB) for Claude to look at; anything else is skipped."""
    if not url.startswith("https://"):
        return None
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=10) as r:
            ext = IMAGE_TYPES.get(r.headers.get_content_type())
            data = r.read(5 * 2**20 + 1)
    except (OSError, ValueError):
        return None
    if not ext or len(data) > 5 * 2**20:
        return None
    with open(path_no_ext + ext, "wb") as f:
        f.write(data)
    return path_no_ext + ext


def locate(frames, caption):
    exe = find_claude()
    if not exe:
        raise RuntimeError("Claude Code was not found on this PC")
    with tempfile.TemporaryDirectory() as tmp:
        names = []
        for i, b64 in enumerate(frames[:8]):
            names.append(f"frame{i + 1}.jpg")
            with open(os.path.join(tmp, names[-1]), "wb") as f:
                f.write(base64.b64decode(b64, validate=True))
        frames_text = (f"The images {', '.join(names)} in the current folder are frames from one video"
                       + (f'. The caption of the video is: "{caption[:1000]}"' if caption else ""))

        # Step 1: read the video's text, search for matching places and collect photos of each.
        found = ask_claude(exe, tmp, frames_text + (
            ". Social media videos usually have text added by the creator: a title or label over the video and a "
            "pin or 📍 tag. Read every bit of on-screen text first. A title like that is normally the exact name of "
            "the restaurant, shop or venue, even when it is spelled loosely or romanised oddly, and the 📍 tag is its "
            "area. Search the web for that name in that area first, then for other places the clues fit (signs, "
            "landmarks, decor, dishes, language). List up to 3 candidate venues, best first, each with its real "
            "address and up to 4 direct image URLs (https, jpg/png/webp) of photos of that venue: inside, outside "
            "or its signature dishes. Get them from pages you fetch, such as review sites, maps listings or the "
            "venue's own site; when you use WebFetch, ask it to list the image URLs on the page. Also give your "
            'best answer so far (place, coordinates, confidence, why). Use confidence "none" if you cannot tell.'),
            SEARCH_SCHEMA)

        # Step 2: download those photos and compare them with the video frames.
        photos, listing = {}, []
        for i, cand in enumerate(found.get("candidates", [])[:3]):
            files = []
            for j, url in enumerate(cand.get("photo_urls", [])[:4]):
                path = download_photo(url, os.path.join(tmp, f"candidate{i + 1}_photo{j + 1}"))
                if path:
                    photos[os.path.basename(path)] = url
                    files.append(os.path.basename(path))
            listing.append(f'Candidate {i + 1}: "{cand.get("name", "")}", {cand.get("address", "")}. '
                           f"Photos: {', '.join(files) or 'none could be downloaded'}.")
        result = {k: found[k] for k in RESULT_PROPS}
        if not photos:
            result["why"] += " (No photos of the place could be downloaded to compare with the video.)"
            return {**result, "matched_photos": []}
        compared = ask_claude(exe, tmp, frames_text + ". Web search found these candidate places:\n"
            + "\n".join(listing)
            + "\nLook at every video frame and every candidate photo. Compare them closely: counter and furniture, "
            "walls and decor, signs and logos, staff uniforms, bowls and tableware, the food itself, lighting. "
            "Choose the candidate whose photos clearly show the same place or food as the video. If none match, "
            "say so and lower your confidence. Give that venue's name, address and coordinates (use web search to "
            "check the coordinates if needed). In matched_photos list the file names of the candidate photos that "
            'clearly match the video. In "why" say in plain words what matched (do not mention file names or '
            'candidate numbers; the reader only sees the place and the matched photos). Use confidence "none" if you cannot tell.',
            COMPARE_SCHEMA)
    compared["matched_photos"] = [photos[f] for f in compared.get("matched_photos", []) if f in photos]
    return compared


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

    def read_json(self, limit):
        length = int(self.headers.get("Content-Length", 0))
        if length > limit:
            raise ValueError("request too large")
        return json.loads(self.rfile.read(length))

    def do_POST(self):
        if self.path not in ("/fetch", "/locate") or not origin_ok(self.headers.get("Origin")):
            return self.send_error(403)
        if self.path == "/locate":
            return self.handle_locate()
        try:
            url = self.read_json(10_000)["url"].strip()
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

    def handle_locate(self):
        try:
            data = self.read_json(30 * 2**20)
            frames, caption = data["frames"], str(data.get("caption", ""))
            if not isinstance(frames, list) or not frames:
                raise ValueError("no frames")
        except (ValueError, KeyError, TypeError):
            return self.fail(400, 'Send JSON like {"frames": ["<base64 jpeg>"], "caption": "..."}')
        try:
            body = json.dumps(locate(frames, caption)).encode()
        except subprocess.TimeoutExpired:
            return self.fail(504, "Claude took too long to answer")
        except Exception as e:  # missing Claude, not logged in, bad answer
            return self.fail(502, str(e))
        self.send_response(200)
        self.send_cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    print(f"Better Maps helper running on http://127.0.0.1:{PORT} - leave this window open.")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
