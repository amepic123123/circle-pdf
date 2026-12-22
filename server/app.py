"""Circle's local server: static files, sign-in, and a guarded path to ChatGPT."""
import hmac
import json
import re
import secrets
import select
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
from contextlib import closing
from datetime import date
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, quote, urlsplit

import chatgpt
from chatgpt import ApiError
from store import JsonFile

HOST, PORT = "127.0.0.1", 8765  # the browser keeps notes per address, so the port must not change
WEB = Path(__file__).resolve().parent.parent / "web"
CONFIG = Path.home() / ".config" / "circle"
MAX_BODY = 8 * 1024 * 1024
MAX_PAGE_TEXT = 12_000
IMAGE = re.compile(r"data:image/(jpeg|png);base64,[A-Za-z0-9+/]+=*")
CSP = ("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; "
       "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; manifest-src 'self'; font-src 'self' data: blob:; "
       "connect-src 'self' blob: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


def browser_key(config=CONFIG):
    """A lasting secret that pairs the student's browser, so other apps on the tablet can't use the API."""
    file = JsonFile(Path(config) / "browser.json")
    data = file.load()
    if not data.get("key"):
        data = {"key": secrets.token_urlsafe(32)}
        file.save(data)
    return data["key"]


def link(port=PORT, config=CONFIG):
    # After "#", so browsers never send it in a request line or a Referer header.
    return f"http://{HOST}:{port}/#key={browser_key(config)}"


VERSION = "1.2.0"
BUSY = 75  # exit code that start.sh checks


class State:
    def __init__(self, config=CONFIG):
        self.key = browser_key(config)
        self.auth = chatgpt.Auth(JsonFile(Path(config) / "auth.json"))
        self.file = JsonFile(Path(config) / "settings.json")
        self.settings = {"model": "", "speed": "fast", "limit": 50, "day": "", "count": 0, **self.file.load()}
        self.lock = threading.Lock()
        self.session = secrets.token_urlsafe(32)
        self.models, self.models_until = [], 0

    def update(self, **changes):
        with self.lock:
            self._write(changes)

    def _write(self, changes):
        new = {**self.settings, **changes}
        self.file.save(new)
        self.settings = new

    def used_today(self):
        s = self.settings
        return s["count"] if s["day"] == date.today().isoformat() else 0

    def take_circle(self):
        with self.lock:
            used, limit = self.used_today(), self.settings["limit"]
            if used >= limit:
                raise ApiError("daily_limit", f"You used all {limit} circles for today. You can change this limit in Settings.", 429)
            self._write({"day": date.today().isoformat(), "count": used + 1})

    def give_back_circle(self):
        with self.lock:
            self._write({"count": max(0, self.used_today() - 1)})

    def get_models(self, fresh=False):
        token = self.auth.access_token()
        if fresh or time.time() > self.models_until:
            self.models = chatgpt.list_models(token)
            self.models_until = time.time() + 600
        return self.models

    def forget_models(self):
        self.models, self.models_until = [], 0

    def status(self):
        s = self.settings
        return {**self.auth.status(), "model": s["model"], "speed": s["speed"], "limit": s["limit"], "used": self.used_today()}


def text(body, key, limit, default=None):
    value = body.get(key, default)
    if not isinstance(value, str) or len(value) > limit:
        raise ApiError("bad_request", f"Invalid {key}.", 400)
    return value


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = f"Circle/{VERSION}"
    timeout = 60
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript", ".mjs": "text/javascript",
                      ".wasm": "application/wasm", ".css": "text/css", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".html": "text/html; charset=utf-8"}

    def __init__(self, *args, state, **kwargs):
        self.state = state
        super().__init__(*args, directory=str(WEB), **kwargs)

    # The callback URL contains a sign-in code, so request lines are never logged.
    def log_message(self, *args):
        pass

    def list_directory(self, path):
        self.send_error(404)

    def end_headers(self):
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    @property
    def origin(self):
        return f"http://{HOST}:{self.server.server_port}"

    def do_GET(self):
        self.route({"/api/session": self.get_session, "/api/status": self.get_status,
                    "/api/models": self.get_models, "/auth/callback": self.get_callback}, super().do_GET)

    def do_HEAD(self):
        self.route({}, super().do_HEAD)

    def do_POST(self):
        self.route({"/api/settings": self.post_settings, "/api/auth/start": self.post_auth_start,
                    "/api/auth/disconnect": self.post_disconnect, "/api/explain": self.post_explain}, None)

    def route(self, routes, static):
        path = urlsplit(self.path).path
        try:
            if self.headers.get("Host") != f"{HOST}:{self.server.server_port}":
                if self.command == "GET" and path == "/" and self.headers.get("Host") == f"localhost:{self.server.server_port}":
                    return self.redirect(f"{self.origin}/")  # same page, but the address sign-in needs
                raise ApiError("forbidden", "Open Circle at " + self.origin, 403)
            if path.startswith("/api/"):
                self.check_caller(path)
            action = routes.get(path)
            if action:
                action()
            elif static and not path.startswith(("/api/", "/auth/")):
                static()
            else:
                raise ApiError("not_found", "Not found.", 404)
        except ApiError as exc:
            self.close_connection = True
            self.send_json({"error": {"code": exc.code, "message": exc.message}}, exc.status)
        except ConnectionError:
            self.close_connection = True

    def check_caller(self, path):
        """Only Circle's own page may use the API."""
        origin = self.headers.get("Origin")
        if (origin != self.origin and (origin is not None or self.command == "POST")) or \
                self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
            raise ApiError("forbidden", "Blocked: this request came from another website.", 403)
        if path == "/api/session":
            if not hmac.compare_digest(self.headers.get("X-Circle-Key", "").encode(), self.state.key.encode()):
                raise ApiError("not_paired", "This browser isn't linked to Circle yet. In Termux, run bash ~/circle/start.sh "
                               "and open the link it shows in this browser.", 403)
        elif not hmac.compare_digest(self.headers.get("X-Circle-Token", "").encode(), self.state.session.encode()):
            raise ApiError("bad_session", "Circle restarted. Reload the page.", 403)

    def send_json(self, data, status=200):
        raw = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(raw)

    def redirect(self, url):
        self.send_response(303)
        self.send_header("Location", url)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def read_json(self):
        try:
            size = int(self.headers.get("Content-Length", ""))
        except ValueError:
            raise ApiError("bad_request", "Missing length.", 411) from None
        if not 0 <= size <= MAX_BODY:
            raise ApiError("bad_request", "The request is too large.", 413)
        try:
            body = json.loads(self.rfile.read(size) or b"{}")
        except ValueError:
            body = None
        if not isinstance(body, dict):
            raise ApiError("bad_request", "Invalid request.", 400)
        return body

    # ------------------------------------------------------------ routes

    def get_session(self):
        self.send_json({"token": self.state.session})

    def get_status(self):
        self.send_json(self.state.status())

    def get_models(self):
        models = self.state.get_models(fresh=True)
        self.send_json({"models": models, "model": self.state.settings["model"]})

    def post_settings(self):
        body, changes = self.read_json(), {}
        if "model" in body:
            changes["model"] = text(body, "model", 200)
            if changes["model"] not in [m["slug"] for m in self.state.get_models()]:
                raise ApiError("bad_model", "That model is not available. Pick another one.", 400)
        if "speed" in body:
            if body["speed"] not in ("fast", "thorough"):
                raise ApiError("bad_request", "Choose Fast or Thorough.", 400)
            changes["speed"] = body["speed"]
        if "limit" in body:
            if type(body["limit"]) is not int or not 1 <= body["limit"] <= 1000:
                raise ApiError("bad_request", "The daily limit must be between 1 and 1000.", 400)
            changes["limit"] = body["limit"]
        self.state.update(**changes)
        self.send_json(self.state.status())

    def post_auth_start(self):
        body = self.read_json()
        self.send_json({"url": self.state.auth.start(f"{self.origin}/auth/callback",
                                                     new_account=body.get("new_account") is True,
                                                     consent=body.get("consent") is True)})

    def get_callback(self):
        try:
            first = self.state.auth.finish(dict(parse_qsl(urlsplit(self.path).query)))
            self.state.forget_models()
            self.redirect("/#connected" + ("-first" if first else ""))
        except ApiError as exc:
            self.redirect("/#sign-in-error=" + quote(exc.message))

    def post_disconnect(self):
        self.read_json()
        revoked = self.state.auth.disconnect()
        self.state.forget_models()
        self.send_json({**self.state.status(), "revoked": revoked})

    def post_explain(self):
        body = self.read_json()
        lang, turns, page = body.get("lang"), body.get("turns", []), body.get("page")
        image = text(body, "image", MAX_BODY)
        if lang not in chatgpt.LANGUAGE or type(page) is not int or not IMAGE.fullmatch(image):
            raise ApiError("bad_request", "Invalid circle.", 400)
        if not isinstance(turns, list) or len(turns) > 60 or not all(
                isinstance(t, dict) and t.get("role") in ("user", "assistant") and isinstance(t.get("text"), str)
                and len(t["text"]) <= 20_000 for t in turns):
            raise ApiError("bad_request", "Invalid conversation.", 400)
        page_text = text(body, "pageText", 1_000_000, "")[:MAX_PAGE_TEXT]

        model = next((m for m in self.state.get_models() if m["slug"] == self.state.settings["model"]), None)
        if not model:
            raise ApiError("bad_model", "Choose a ChatGPT model in Settings first.", 400)
        if not model["images"]:
            raise ApiError("no_images", f"{model['name']} can't read images. Pick another model in Settings.", 400)
        # Without an effort the model uses its own default, which can think for a long time before writing.
        effort = "low" if self.state.settings["speed"] == "fast" and "low" in model["efforts"] else None
        request = chatgpt.build_request(model["slug"], lang, page, page_text, image, turns, effort)
        token = self.state.auth.access_token()

        is_circle = not turns  # follow-ups on an existing circle are not counted
        if is_circle:
            self.state.take_circle()
        said_anything = False
        try:
            with closing(self.pump(chatgpt.stream_answer, token, request)) as pieces:
                for kind, value in pieces:
                    said_anything = said_anything or bool(kind == "text" and value)
                    self.send_line({kind: value})
        finally:
            if is_circle and not said_anything:
                self.state.give_back_circle()

    # ------------------------------------------------------------ streaming

    def pump(self, stream, token, request):
        """Relay an answer, and cut the ChatGPT connection as soon as the page goes away."""
        upstream, done = [], threading.Event()

        def watch():
            while not done.is_set():
                if select.select([self.connection], [], [], 0.25)[0]:
                    done.set()  # the page closed the connection (Stop, or tab closed)
                    for s in upstream:
                        try:
                            s.shutdown(socket.SHUT_RDWR)
                        except OSError:
                            pass

        def register(sock):
            upstream.append(sock)
            if done.is_set():  # stopped while still connecting
                sock.shutdown(socket.SHUT_RDWR)

        self.started = False
        watcher = threading.Thread(target=watch, daemon=True)
        watcher.start()
        try:
            for piece in stream(token, request, register):
                yield "text", piece
            yield "done", True
        except ApiError as exc:
            if done.is_set():
                raise ConnectionAbortedError from None
            if not self.started:
                raise
            yield "error", {"code": exc.code, "message": exc.message}
        finally:
            done.set()
            watcher.join()

    def send_line(self, data):
        if not self.started:
            self.started = True
            self.close_connection = True
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
        self.wfile.write(json.dumps(data, ensure_ascii=False).encode() + b"\n")
        self.wfile.flush()


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 32

    def __init__(self, port=PORT, config=CONFIG):
        state = State(config)
        super().__init__((HOST, port), lambda *a, **k: Handler(*a, state=state, **k))
        self.state = state

    def handle_error(self, request, client_address):
        if not isinstance(sys.exception(), (ConnectionError, TimeoutError)):
            # Locations only: exception text could contain request data.
            print("Unexpected error:", type(sys.exception()).__name__, file=sys.stderr)
            traceback.print_tb(sys.exception().__traceback__)


def main():
    if not (WEB / "vendor" / "pdfjs" / "pdf.min.mjs").exists():
        sys.exit("The PDF library is missing. Run:  bash setup.sh")
    try:
        server = Server()
    except OSError:
        # No link here: if another app holds the port, opening the link would give it the key.
        print(f"Port {PORT} is busy. If Circle is already running in another Termux session, keep using that one.\n"
                 "If you just updated Circle, stop the old one with: pkill -f server/app.py   then start again.\n"
                 "If not, another app is using the port: don't open Circle in Chrome. Restart the tablet and try again.")
        sys.exit(BUSY)
    print(f"Circle {VERSION} is running. If Chrome didn't open, open this private link in Chrome:\n\n{link()}\n\n"
          "Don't share the link. To stop Circle, press Ctrl+C here.", flush=True)
    if opener := shutil.which("termux-open-url"):
        subprocess.Popen([opener, link()])
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nCircle stopped.")


if __name__ == "__main__":
    main()
