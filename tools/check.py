"""Finds out why answers don't arrive: times each step between this tablet and ChatGPT.

Prints no sign-in data. Sends two tiny questions, which use a little of the ChatGPT plan.
"""
import base64
import http.client
import json
import os
import socket
import struct
import sys
import time
import zlib
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "server"))
import app  # noqa: E402
import chatgpt  # noqa: E402
from store import JsonFile  # noqa: E402

LIMIT = 40  # seconds of silence before a step counts as stuck


def noise_png(side=280):
    """About 235 KB, the size of a large crop, because noise can't be compressed."""
    rows = b"".join(b"\0" + os.urandom(side * 3) for _ in range(side))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", side, side, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(rows, 0)) + chunk(b"IEND", b""))
    return "data:image/png;base64," + base64.b64encode(png).decode()


def step(name, work):
    print(f"{name}: ", end="", flush=True)
    began = time.monotonic()
    try:
        result = work()
    except chatgpt.ApiError as exc:
        result = f"FAILED, {exc.code}"
    except TimeoutError:
        result = "STUCK"
    except (OSError, http.client.HTTPException) as exc:
        result = f"FAILED, {type(exc).__name__}"
    print(f"{result} ({time.monotonic() - began:.1f} s)", flush=True)


def running_server(port):
    try:
        conn = http.client.HTTPConnection(app.HOST, port, timeout=5)
        conn.request("HEAD", "/")
        server = conn.getresponse().getheader("Server", "")
        conn.close()
    except ConnectionRefusedError:
        return "not running"
    return "this version" if f"Circle/{app.VERSION} " in server + " " else "OLD VERSION, stop it and start Circle again"


def reach(family):
    u = urlsplit(chatgpt.API_URL)
    address = socket.getaddrinfo(u.hostname, u.port or 443, family, socket.SOCK_STREAM)[0][4]
    with socket.socket(family, socket.SOCK_STREAM) as s:
        s.settimeout(8)
        s.connect(address)
    return "ok"


def ask(token, body):
    raw = json.dumps(body)
    conn, path = chatgpt._connect(f"{chatgpt.API_URL}/responses", 20)
    try:
        conn.sock.settimeout(LIMIT)
        began = time.monotonic()

        def lap(what):
            print(f"{what} {time.monotonic() - began:.1f} s, ", end="", flush=True)
        lap("connected")
        conn.request("POST", path, raw, {"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                                         "Accept": "text/event-stream", "User-Agent": "Circle"})
        lap(f"sent {len(raw) // 1000} KB")
        resp = conn.getresponse()
        lap(f"reply {resp.status}")
        if resp.status != 200:
            data = resp.read()
            try:
                return f"FAILED, {chatgpt.error_code(json.loads(data)) or 'no reason given'}"
            except ValueError:
                return "FAILED, no reason given"
        for event in chatgpt._events(resp):
            if time.monotonic() - began > 2 * LIMIT:
                raise TimeoutError
            if event.get("type") == "response.output_text.delta":
                return "first words arrived"
            if event.get("type") in ("response.failed", "error"):
                return f"FAILED, {chatgpt.error_code(event.get('response') or event)}"
        return "FAILED, ended without an answer"
    finally:
        conn.close()


def main(config=app.CONFIG, port=app.PORT):
    print(f"Circle {app.VERSION} check. Takes up to 4 minutes.\n")
    step("1. Circle server", lambda: running_server(port))
    step("2. IPv4", lambda: reach(socket.AF_INET))
    step("3. IPv6", lambda: reach(socket.AF_INET6))
    # Never refreshes the token here: two refreshes at once would end the sign-in.
    auth = JsonFile(Path(config) / "auth.json").load()
    settings = JsonFile(Path(config) / "settings.json").load()
    token, slug = auth.get("access_token"), settings.get("model")
    if not token or auth.get("expires_at", 0) < time.time() + 60:
        print("\nThe sign-in needs renewing first. Start Circle, open Settings in Chrome, then run this again.")
        return
    models = []

    def load():
        models.extend(chatgpt.list_models(token))
        return "ok"
    step("4. Model list", load)
    model = next((m for m in models if m["slug"] == slug), None)
    if not model:
        print("\nNo usable model is chosen. Pick one in Circle's Settings, then run this again.")
        return
    effort = "low" if settings.get("speed", "fast") == "fast" and "low" in model["efforts"] else None
    print(f"   Model: {model['name']}, thinking: {effort or 'model default'}")
    body = chatgpt.build_request(slug, "en", 1, "", noise_png(), [], effort)
    small = {**body, "input": [{"role": "user", "content": "Reply with the word ok."}]}
    step("5. Short question", lambda: ask(token, small))
    step("6. With a picture", lambda: ask(token, body))
    print("\nDone. Send a photo of this screen.")


if __name__ == "__main__":
    main()
