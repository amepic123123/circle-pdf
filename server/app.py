"""Circle's server: static files, login, the synced library, and a guarded path to ChatGPT."""
import hashlib
import hmac
import json
import os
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
from store import Database, JsonFile

HOST, PORT = "127.0.0.1", 8765  # the browser keeps notes per address, so the port must not change
WEB = Path(__file__).resolve().parent.parent / "web"
CONFIG = Path.home() / ".config" / "circle"
MAX_BODY = 8 * 1024 * 1024
MAX_FILE = 1024 * 1024 * 1024
MAX_PAGE_TEXT = 12_000
SHORTEST_PASSWORD = 10
WRONG_PASSWORDS, WRONG_WINDOW = 20, 15 * 60
STORES = ("docs", "marks", "circles")
OPEN = ("/api/setup", "/api/login")  # everything else under /api/ needs a logged-in device
FILE = re.compile(r"/api/files/([0-9a-f]{64})")
ITEM_ID = re.compile(r"[0-9A-Za-z-]{1,100}")
IMAGE = re.compile(r"data:image/(jpeg|png);base64,[A-Za-z0-9+/]+=*")
CSP = ("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; "
       "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; manifest-src 'self'; font-src 'self' data: blob:; "
       "connect-src 'self' blob: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


VERSION = "2.0.0"
BUSY = 75  # exit code that start.sh checks


class State:
    def __init__(self, config=CONFIG):
        self.db = Database(config)
        self.auth = chatgpt.Auth(JsonFile(Path(config) / "auth.json"))
        self.file = JsonFile(Path(config) / "settings.json")
        self.settings = {"model": "", "speed": "fast", "limit": 50, "day": "", "count": 0, **self.file.load()}
        self.lock = threading.Lock()
        # Only the person who sees the terminal can choose the first password.
        self.setup = "" if self.db.info("password") else secrets.token_urlsafe(32)
        self.login_lock = threading.Lock()  # one check at a time, because each one is slow and uses 32 MB on purpose
        self.wrong = {True: [], False: []}
        self.models, self.models_until = [], 0

    def update(self, **changes):
        with self.lock:
            self._write(changes)

    def _write(self, changes):
        new = {**self.settings, **changes}
        self.file.save(new)
        self.settings = new

    def choose_password(self, key, password):
        with self.login_lock:
            if not self.setup or not hmac.compare_digest(key.encode(), self.setup.encode()):
                raise ApiError("setup_done", "This setup link was already used. Log in with your password.", 403)
            if len(password) < SHORTEST_PASSWORD:
                raise ApiError("bad_request", f"Use at least {SHORTEST_PASSWORD} characters.", 400)
            self.db.set_password(password)
            self.setup = ""

    def check_password(self, password, public):
        """Guesses through the public address are counted apart, so they can't lock out the computer itself."""
        with self.login_lock:
            if self.setup:
                raise ApiError("no_password", "No password is set yet. Open the setup link shown where Circle runs.", 403)
            now = time.time()
            wrong = self.wrong[public] = [t for t in self.wrong[public] if now - t < WRONG_WINDOW]
            if len(wrong) >= WRONG_PASSWORDS:
                raise ApiError("too_many", "Too many wrong passwords. Try again in 15 minutes.", 429)
            if not self.db.password_is(password):
                wrong.append(now)
                raise ApiError("wrong_password", "That password is wrong.", 403)

    def reset_password(self):
        self.db.forget_password()
        self.setup = secrets.token_urlsafe(32)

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
        self.route({"/api/status": self.get_status,
                    "/api/models": self.get_models, "/auth/callback": self.get_callback, "/api/devices": self.get_devices,
                    "/api/sync": self.get_sync, "/api/files": self.get_files, **self.file_route(self.get_file)}, super().do_GET)

    def do_HEAD(self):
        self.route({}, super().do_HEAD)

    def do_POST(self):
        self.route({"/api/settings": self.post_settings, "/api/auth/start": self.post_auth_start,
                    "/api/auth/disconnect": self.post_disconnect, "/api/explain": self.post_explain,
                    "/api/setup": self.post_setup, "/api/login": self.post_login, "/api/devices/remove": self.post_remove_device,
                    "/api/sync": self.post_sync}, None)

    def do_PUT(self):
        self.route(self.file_route(self.put_file), None)

    def file_route(self, action):
        return {self.path: action} if FILE.fullmatch(self.path) else {}

    def route(self, routes, static):
        path = urlsplit(self.path).path
        try:
            if self.headers.get("Host") not in [urlsplit(o).netloc for o in self.server.origins]:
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
        if (origin not in self.server.origins and (origin is not None or self.command not in ("GET", "HEAD"))) or \
                self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
            raise ApiError("forbidden", "Blocked: this request came from another website.", 403)
        self.device = None if path in OPEN else self.state.db.device(self.headers.get("X-Circle-Token", ""))
        if self.device is None and path not in OPEN:
            raise ApiError("not_logged_in", "Log in to Circle.", 401)

    @property
    def is_public(self):
        return self.headers.get("Host") != urlsplit(self.origin).netloc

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

    def body_size(self, limit):
        try:
            size = int(self.headers.get("Content-Length", ""))
        except ValueError:
            raise ApiError("bad_request", "Missing length.", 411) from None
        if not 0 <= size <= limit:
            raise ApiError("bad_request", "The request is too large.", 413)
        return size

    def read_json(self):
        try:
            body = json.loads(self.rfile.read(self.body_size(MAX_BODY)) or b"{}")
        except ValueError:
            body = None
        if not isinstance(body, dict):
            raise ApiError("bad_request", "Invalid request.", 400)
        return body

    # ------------------------------------------------------------ routes

    def log_in(self):
        agent = self.headers.get("User-Agent", "")
        name = next((n for n in ("Android", "iPad", "iPhone", "Windows", "Mac", "Linux") if n in agent), "Unknown device")
        self.send_json({"token": self.state.db.add_device(name)})

    def post_setup(self):
        body = self.read_json()
        self.state.choose_password(text(body, "key", 200), text(body, "password", 200))
        self.log_in()

    def post_login(self):
        self.state.check_password(text(self.read_json(), "password", 200), self.is_public)
        self.log_in()

    def get_devices(self):
        self.send_json({"devices": [{"id": id, "name": name, "seen": seen, "this": id == self.device} for id, name, seen in
                                    self.state.db.rows("SELECT id, name, seen FROM devices ORDER BY seen DESC, id DESC")]})

    def post_remove_device(self):
        id = self.read_json().get("id", self.device)  # without an id: log out this device
        if type(id) is not int:
            raise ApiError("bad_request", "Invalid device.", 400)
        self.state.db.run("DELETE FROM devices WHERE id = ?", id)
        self.send_json({})

    def get_sync(self):
        since = dict(parse_qsl(urlsplit(self.path).query)).get("since", "")
        if not re.fullmatch(r"[0-9]{1,15}", since):
            raise ApiError("bad_request", "Invalid number.", 400)
        items, seq = self.state.db.since(int(since))
        self.send_json({"db": self.state.db.id, "items": items, "seq": seq, "last": self.state.db.last()})

    def post_sync(self):
        changes = self.read_json().get("changes")
        if not isinstance(changes, list) or not all(
                isinstance(c, dict) and c.get("store") in STORES and isinstance(c.get("id"), str) and ITEM_ID.fullmatch(c["id"])
                and (c.get("value") is None or isinstance(c["value"], dict) and c["value"].get("id") == c["id"])
                for c in changes):
            raise ApiError("bad_request", "Invalid changes.", 400)
        before, seq = self.state.db.save([(c["store"], c["id"], c.get("value")) for c in changes])
        self.send_json({"before": before, "seq": seq})

    def get_files(self):
        self.send_json({"files": [f.name for f in self.state.db.files.iterdir() if len(f.name) == 64]})

    def get_file(self):
        try:
            file = open(self.state.db.files / FILE.fullmatch(self.path)[1], "rb")
        except FileNotFoundError:
            raise ApiError("no_file", "This PDF isn't on the server yet. Open Circle on the device that has it, "
                           "or open the same PDF here.", 404) from None
        with file:
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(os.fstat(file.fileno()).st_size))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            shutil.copyfileobj(file, self.wfile, 1024 * 1024)

    def put_file(self):
        """Saves a PDF under its SHA-256, and only if the bytes match it."""
        name, left = FILE.fullmatch(self.path)[1], self.body_size(MAX_FILE)
        tmp, digest = self.state.db.files / f".{secrets.token_hex(8)}", hashlib.sha256()
        try:
            with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as f:
                while left:
                    piece = self.rfile.read(min(left, 1024 * 1024))
                    if not piece:
                        raise ConnectionAbortedError
                    f.write(piece)
                    digest.update(piece)
                    left -= len(piece)
                f.flush()
                os.fsync(f.fileno())
            if digest.hexdigest() != name:
                raise ApiError("bad_file", "The PDF arrived damaged. Circle will try again.", 400)
            os.replace(tmp, self.state.db.files / name)
        finally:
            tmp.unlink(missing_ok=True)
        self.send_json({})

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
        if self.is_public:  # OpenAI only sends people back to 127.0.0.1, which is this computer
            raise ApiError("local_only", f"Connect ChatGPT on the computer that runs Circle: open {self.origin} there. "
                           "After that it works on all your devices.", 400)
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

    def __init__(self, port=PORT, config=CONFIG, public=None):
        state = State(config)
        super().__init__((HOST, port), lambda *a, **k: Handler(*a, state=state, **k))
        self.state = state
        self.origins = [f"http://{HOST}:{self.server_port}"] + ([public] if public else [])

    def server_close(self):
        super().server_close()
        self.state.db.close()

    def link(self, origin=None):
        # After "#", so browsers never send it in a request line or a Referer header.
        return (origin or self.origins[0]) + "/" + (f"#setup={self.state.setup}" if self.state.setup else "")

    def handle_error(self, request, client_address):
        if not isinstance(sys.exception(), (ConnectionError, TimeoutError)):
            # Locations only: exception text could contain request data.
            print("Unexpected error:", type(sys.exception()).__name__, file=sys.stderr)
            traceback.print_tb(sys.exception().__traceback__)


def main():
    if not (WEB / "vendor" / "pdfjs" / "pdf.min.mjs").exists():
        sys.exit("The PDF library is missing. Run:  bash setup.sh")
    public = os.environ.get("CIRCLE_URL", "").rstrip("/")  # set by share.sh
    if public and not re.fullmatch(r"https://[a-z0-9.-]+", public):
        sys.exit("CIRCLE_URL must look like https://circle.example.com")
    try:
        server = Server(public=public)
    except OSError:
        # No link here: if another app holds the port, opening Circle would show it the notes and the login.
        print(f"Port {PORT} is busy. If Circle is already running in another Termux session, keep using that one.\n"
                 "If you just updated Circle, stop the old one with: pkill -f server/app.py   then start again.\n"
                 "If not, another app is using the port: don't open Circle in Chrome. Restart the tablet and try again.")
        sys.exit(BUSY)
    if "reset-password" in sys.argv[1:]:
        server.state.reset_password()
    print(f"Circle {VERSION} is running. To stop it, press Ctrl+C here.\n")
    if server.state.setup:
        print("Choose your password first. The link works once, so don't share it.\n")
    print(f"On this device:\n\n{server.link()}\n", flush=True)
    if public:
        print(f"On your other devices:\n\n{server.link(public)}\n\nConnect ChatGPT on this computer.", flush=True)
    if opener := shutil.which("termux-open-url"):
        subprocess.Popen([opener, server.link()])
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nCircle stopped.")


if __name__ == "__main__":
    main()
