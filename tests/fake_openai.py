"""A stand-in for auth.openai.com and api.openai.com. Test use only."""
import base64
import hashlib
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit

from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.hashes import SHA256

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "server"))
import chatgpt  # noqa: E402

FULL_SCOPE = chatgpt.SCOPES
ANSWER = ["الفكرة الرئيسية: هاد الـ **transistor** ", "بشتغل زي مفتاح.\n\n", "1. الـ Gate بتحكم بالتيار.\n",
          "2. الـ Source هو مصدر التيار.\n", "<img src=x onerror=alert(1)>"]


class FakeOpenAI(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server_port}"
        self.key = rsa.generate_private_key(65537, 2048)
        self.reset()
        threading.Thread(target=self.serve_forever, args=(0.02,), daemon=True).start()

    def reset(self):
        self.codes, self.used_refresh, self.refresh = {}, set(), "refresh-0"
        self.access, self.refreshes, self.revoked, self.bodies, self.authorizes = "access-0", 0, [], [], []
        self.scope, self.claims, self.token_error, self.delay = FULL_SCOPE, {}, None, 0
        self.api_error, self.stream_end, self.piece_delay, self.stream_closed = None, "completed", 0, threading.Event()
        self.answer, self.stall = ANSWER, 0
        self.models = [{"slug": "vision-one", "display_name": "Vision One", "visibility": "list", "input_modalities": ["text", "image"],
                        "supported_reasoning_levels": [{"effort": "low"}, {"effort": "medium"}]},
                       {"slug": "text-only", "display_name": "Text Only", "visibility": "list", "input_modalities": ["text"]},
                       {"slug": "secret", "display_name": "Secret", "visibility": "hide"}]

    def patch(self):
        """Point Circle at this server."""
        chatgpt.AUTHORIZE_URL = self.url + "/authorize"
        chatgpt.TOKEN_URL = self.url + "/token"
        chatgpt.REVOKE_URL = self.url + "/revoke"
        chatgpt.JWKS_URL = self.url + "/jwks"
        chatgpt.API_URL = self.url + "/v1"

    def id_token(self, client_id, nonce):
        claims = {"iss": chatgpt.ISSUER, "aud": client_id, "sub": "user-1", "email": "student@example.com",
                  "exp": time.time() + 3600, "nonce": nonce, **self.claims}
        body = ".".join(chatgpt.b64url(json.dumps(x).encode()) for x in ({"alg": "RS256", "kid": "k1"}, claims))
        return body + "." + chatgpt.b64url(self.key.sign(body.encode(), padding.PKCS1v15(), SHA256()))

    def issue(self):
        n = self.refreshes
        self.access, self.refresh = f"access-{n}", f"refresh-{n}"
        return {"access_token": self.access, "refresh_token": self.refresh, "token_type": "Bearer",
                "expires_in": 3600, "scope": self.scope}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, data, status=200, headers=()):
        raw = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(raw)))
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        s, u = self.server, urlsplit(self.path)
        if u.path == "/authorize":
            q = dict(parse_qsl(u.query))
            s.authorizes.append(q)
            code = f"code-{len(s.authorizes)}"
            client = "oaiapp_test" if q["client_id"] == "dynamic_agent_client" else q["client_id"]
            s.codes[code] = {**q, "issued": client}
            self.reply({}, 302, [("Location", q["redirect_uri"] + "?" + urlencode(
                {"code": code, "state": q["state"], "scope": s.scope, "client_id": client}))])
        elif u.path == "/jwks":
            n = s.key.public_key().public_numbers()
            enc = lambda i: chatgpt.b64url(i.to_bytes((i.bit_length() + 7) // 8, "big"))
            self.reply({"keys": [{"kty": "RSA", "kid": "k1", "use": "sig", "alg": "RS256", "n": enc(n.n), "e": enc(n.e)}]})
        elif u.path == "/v1/models":
            ok = self.headers["Authorization"] == f"Bearer {s.access}"
            self.reply({"models": s.models} if ok else {"detail": "bad token"}, 200 if ok else 401)

    def do_POST(self):
        s = self.server
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/v1/responses":
            return self.answer_stream(json.loads(raw))
        form = dict(parse_qsl(raw.decode()))
        if self.path == "/revoke":
            s.revoked.append(form)
            return self.reply({})
        time.sleep(s.delay)
        if s.token_error:
            return self.reply(*s.token_error)
        if form["grant_type"] == "authorization_code":
            start = s.codes.pop(form["code"], None)
            challenge = chatgpt.b64url(hashlib.sha256(form["code_verifier"].encode()).digest())
            if not start or challenge != start["code_challenge"] or any(
                    form[k] != start[k] for k in ("redirect_uri", "resource")) or form["client_id"] != start["issued"]:
                return self.reply({"error": "invalid_grant"}, 400)
            return self.reply({**s.issue(), "id_token": s.id_token(form["client_id"], start["nonce"])})
        if form["refresh_token"] != s.refresh or form["refresh_token"] in s.used_refresh:
            return self.reply({"error": {"code": "refresh_token_reused"}}, 400)
        s.used_refresh.add(form["refresh_token"])
        s.refreshes += 1
        self.reply(s.issue())

    def answer_stream(self, body):
        s = self.server
        s.bodies.append(body)
        if s.api_error:
            return self.reply(*s.api_error)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def send(event):
            self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())
            self.wfile.flush()
        try:
            send({"type": "response.created"})
            for _ in range(s.stall * 10):  # busy but never writing
                self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
                time.sleep(0.1)
            for piece in s.answer:
                time.sleep(s.piece_delay)
                send({"type": "response.output_text.delta", "delta": piece})
            if s.stream_end == "completed":
                send({"type": "response.completed", "response": {}})
            elif s.stream_end:
                send({"type": "response.failed", "response": {"error": {"code": s.stream_end}}})
        except OSError:
            s.stream_closed.set()
