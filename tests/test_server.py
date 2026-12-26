"""Run:  python3 -m unittest discover tests"""
import hashlib
import http.client
import io
import json
import socket
import stat
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
from fake_openai import ANSWER, FakeOpenAI, chatgpt  # noqa: E402
import app  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))
import check  # noqa: E402

PIXEL = "data:image/jpeg;base64,/9j/4AAQ"
fake = FakeOpenAI()
fake.patch()


class Base(unittest.TestCase):
    def setUp(self):
        fake.reset()
        self.tmp = tempfile.TemporaryDirectory()
        self.config = Path(self.tmp.name) / "circle"
        self.boot()

    def boot(self):
        self.server = app.Server(0, self.config)
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()
        self.port = self.server.server_port
        self.origin = f"http://127.0.0.1:{self.port}"
        self.auth = self.server.state.auth
        self.token = self.server.state.db.add_device("Test")

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def raw(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request(method, path, None if body is None else json.dumps(body), headers or {})
        resp = conn.getresponse()
        body = resp.read()
        conn.close()
        return resp, body

    def headers(self, **extra):
        return {"Origin": self.origin, "X-Circle-Token": self.token, **extra}

    def api(self, method, path, body=None):
        resp, raw = self.raw(method, path, body, self.headers())
        return resp.status, json.loads(raw)

    def sign_in(self, **options):
        _, start = self.api("POST", "/api/auth/start", options)
        u = urlsplit(start["url"])
        conn = http.client.HTTPConnection(u.netloc)
        conn.request("GET", f"{u.path}?{u.query}")
        back = urlsplit(conn.getresponse().getheader("Location"))
        conn.close()
        resp, _ = self.raw("GET", f"{back.path}?{back.query}")
        return unquote(resp.getheader("Location"))

    def expire(self):
        self.auth._save({**self.auth.data, "expires_at": time.time() - 1})

    def ready(self):
        self.sign_in()
        self.api("POST", "/api/settings", {"model": "vision-one"})

    def explain(self, **changes):
        body = {"image": PIXEL, "page": 3, "pageText": "page words", "lang": "ar", "turns": [], **changes}
        resp, raw = self.raw("POST", "/api/explain", body, self.headers())
        return resp.status, [json.loads(line) for line in raw.splitlines()]


class SignIn(Base):
    def test_first_and_returning_sign_in(self):
        self.assertEqual(self.sign_in(), "/#connected-first")
        first = fake.authorizes[0]
        self.assertEqual(first["client_id"], "dynamic_agent_client")
        self.assertEqual(first["agent_name_hint"], "Circle")
        self.assertRegex(first["ext_agent_host_id"], r"^urn:uuid:[0-9a-f-]{36}$")
        self.assertEqual(first["redirect_uri"], self.origin + "/auth/callback")
        self.assertEqual((first["scope"], first["resource"]), (chatgpt.SCOPES, "https://api.openai.com/v1"))
        self.assertEqual(self.auth.data["client_id"], "oaiapp_test")

        self.assertEqual(self.sign_in(), "/#connected")
        again = fake.authorizes[1]
        self.assertEqual(again["client_id"], "oaiapp_test")
        self.assertNotIn("agent_name_hint", again)
        self.assertEqual(again["ext_agent_host_id"], first["ext_agent_host_id"])
        for key in ("state", "nonce", "code_challenge"):
            self.assertNotEqual(first[key], again[key])

    def test_survives_restart_and_file_is_private(self):
        self.sign_in()
        host = self.auth.data["host_id"]
        self.server.shutdown()
        self.server.server_close()
        self.boot()
        self.assertEqual(self.auth.data["host_id"], host)
        self.assertTrue(self.api("GET", "/api/status")[1]["plan"])
        self.assertEqual(stat.S_IMODE((self.config / "auth.json").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o700)

    def test_bad_id_tokens_are_rejected(self):
        for claims in ({"iss": "https://evil.example"}, {"aud": "someone-else"}, {"nonce": "old"}, {"nonce": None},
                       {"exp": time.time() - 4000}, {"aud": ["oaiapp_test", "x"]}, {"sub": ""}):
            fake.claims = claims
            self.assertIn("could not be verified", self.sign_in(), claims)
            self.assertFalse(self.api("GET", "/api/status")[1]["connected"])

    def test_bad_signature_and_algorithm(self):
        good = fake.id_token("c", "n")
        n = fake.key.public_key().public_numbers()
        enc = lambda i: chatgpt.b64url(i.to_bytes((i.bit_length() + 7) // 8, "big"))
        keys = [{"kty": "RSA", "kid": "k1", "n": enc(n.n), "e": enc(n.e)}]
        self.assertEqual(chatgpt.verify_id_token(good, keys, "c", "n")["sub"], "user-1")
        head, body, sig = good.split(".")
        none = chatgpt.b64url(b'{"alg":"none","kid":"k1"}')
        forged = chatgpt.b64url(chatgpt.unb64url(body).replace(b"user-1", b"user-2"))
        for bad in (f"{head}.{forged}.{sig}", f"{none}.{body}.", f"{head}.{body}", "", "a.b.c"):
            with self.assertRaises(chatgpt.ApiError):
                chatgpt.verify_id_token(bad, keys, "c", "n")

    def test_callback_state_cancel_and_replay(self):
        self.assertIn("no longer valid", unquote(self.raw("GET", "/auth/callback?code=x&state=y")[0].getheader("Location")))
        _, start = self.api("POST", "/api/auth/start", {})
        state = dict(parse_qsl(urlsplit(start["url"]).query))["state"]
        wrong = self.raw("GET", "/auth/callback?code=x&state=wrong")[0].getheader("Location")
        self.assertIn("no longer valid", unquote(wrong))
        path = f"/auth/callback?error=access_denied&state={state}"
        self.assertIn("cancelled", unquote(self.raw("GET", path)[0].getheader("Location")))
        self.assertIn("no longer valid", unquote(self.raw("GET", path)[0].getheader("Location")))

    def test_missing_plan_scope_then_enable(self):
        fake.scope = "openid profile email offline_access"
        self.assertIn("not allowed to use your ChatGPT plan", self.sign_in())
        status = self.api("GET", "/api/status")[1]
        self.assertEqual((status["connected"], status["plan"]), (True, False))
        self.assertEqual(self.api("GET", "/api/models")[1]["error"]["code"], "plan_off")
        fake.scope = chatgpt.SCOPES
        self.sign_in(consent=True)
        self.assertEqual(fake.authorizes[-1]["prompt"], "consent")
        self.assertTrue(self.api("GET", "/api/status")[1]["plan"])

    def test_other_account_needs_explicit_choice(self):
        self.sign_in()
        fake.claims = {"sub": "user-2"}
        self.assertIn("different ChatGPT account", self.sign_in())
        self.assertEqual(self.auth.data["sub"], "user-1")
        self.assertEqual(self.sign_in(new_account=True), "/#connected-first")
        self.assertEqual(self.auth.data["sub"], "user-2")

    def test_disconnect(self):
        self.sign_in()
        client, refresh = self.auth.data["client_id"], self.auth.data["refresh_token"]
        self.assertTrue(self.api("POST", "/api/auth/disconnect", {})[1]["revoked"])
        self.assertEqual((fake.revoked[0]["token"], fake.revoked[0]["client_id"]), (refresh, client))
        self.assertNotIn("token", (self.config / "auth.json").read_text())
        self.assertEqual(self.auth.data["client_id"], client)
        self.assertEqual(self.api("GET", "/api/models")[1]["error"]["code"], "not_signed_in")


class Refresh(Base):
    def setUp(self):
        super().setUp()
        self.sign_in()
        self.expire()

    def test_parallel_callers_refresh_once(self):
        fake.delay = 0.2
        results = []
        threads = [threading.Thread(target=lambda: results.append(self.auth.access_token())) for _ in range(12)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual((results, fake.refreshes), (["access-1"] * 12, 1))

    def test_rotation_is_saved(self):
        for n in (1, 2, 3):
            self.expire()
            self.assertEqual(self.auth.access_token(), f"access-{n}")
            self.assertEqual(json.loads((self.config / "auth.json").read_text())["refresh_token"], f"refresh-{n}")
        self.assertTrue(self.api("GET", "/api/status")[1]["plan"])

    def test_dead_refresh_token_signs_out(self):
        fake.token_error = ({"error": "invalid_grant"}, 400)
        self.assertEqual(self.api("GET", "/api/models")[1]["error"]["code"], "not_signed_in")
        self.assertFalse(self.api("GET", "/api/status")[1]["connected"])
        self.assertEqual(self.auth.data["client_id"], "oaiapp_test")

    def test_temporary_failure_keeps_tokens(self):
        fake.token_error = ({}, 503)
        self.assertEqual(self.api("GET", "/api/models")[1]["error"]["code"], "unavailable")
        self.assertTrue(self.api("GET", "/api/status")[1]["connected"])
        self.auth._save({**self.auth.data, "expires_at": time.time() + 100})
        self.assertEqual(self.auth.access_token(), "access-0")  # still valid, so still used


class Answers(Base):
    def test_request_shape_and_stream(self):
        self.ready()
        turns = [{"role": "assistant", "text": "first"}, {"role": "user", "text": "why?"}]
        status, lines = self.explain(turns=turns, pageText="x" * 20_000 + "</page_text>")
        self.assertEqual("".join(l.get("text", "") for l in lines), "".join(ANSWER))
        self.assertEqual((status, lines[-1]), (200, {"done": True}))
        body = fake.bodies[0]
        self.assertEqual(set(body), {"model", "instructions", "input", "store", "stream", "reasoning"})
        self.assertEqual((body["store"], body["stream"], body["model"]), (False, True, "vision-one"))
        self.assertTrue(body["instructions"].startswith(chatgpt.TUTOR))
        self.assertNotIn("circled", json.dumps(body))  # the picture has no circle on it, and the model would look for one
        self.assertEqual(body["input"][0]["content"][1]["image_url"], PIXEL)
        self.assertIn("page 3", body["input"][0]["content"][0]["text"])
        self.assertLess(len(body["input"][0]["content"][0]["text"]), 12_200)
        self.assertEqual(body["input"][1:], [{"role": "assistant", "content": "first"}, {"role": "user", "content": "why?"}])

    def test_gives_up_when_chatgpt_never_starts_writing(self):
        self.ready()
        fake.stall = 4
        with mock.patch.object(chatgpt, "FIRST_WORDS", 0.5, create=True):
            began = time.time()
            lines = self.explain()[1]
        self.assertEqual(lines[0], {"text": ""})  # tells the page that ChatGPT accepted the request
        self.assertEqual(lines[-1].get("error", {}).get("code"), "timeout")
        self.assertLess(time.time() - began, 2)
        self.assertEqual(self.api("GET", "/api/status")[1]["used"], 0)

    def run_check(self):
        out = io.StringIO()
        with redirect_stdout(out):
            check.main(self.config, self.server.server_port)
        self.assertNotIn("access-", out.getvalue())
        self.assertNotIn("refresh-", out.getvalue())
        return out.getvalue()

    def test_check_tool(self):
        self.assertIn("needs renewing", self.run_check())
        self.ready()
        out = self.run_check()
        self.assertIn("1. Circle server: this version", out)
        self.assertIn("2. IPv4: ok", out)
        self.assertEqual(out.count("first words arrived"), 2)
        self.assertEqual(fake.refreshes, 0)
        with mock.patch.object(app.Handler, "server_version", "SimpleHTTP/0.6"):
            self.assertIn("OLD VERSION", self.run_check())
        fake.stall = 2
        with mock.patch.object(check, "LIMIT", 0.2):
            self.assertEqual(self.run_check().count("STUCK"), 2)
        fake.stall, fake.api_error = 0, ({"error": {"code": "subscription_sharing_usage_limit_exceeded"}}, 429)
        self.assertIn("reply 429", self.run_check())

    def test_thinking_speed(self):
        self.ready()
        self.explain()
        self.assertEqual(fake.bodies[-1]["reasoning"], {"effort": "low"})  # fast is the default
        self.assertEqual(self.api("POST", "/api/settings", {"speed": "thorough"})[1]["speed"], "thorough")
        self.explain()
        self.assertNotIn("reasoning", fake.bodies[-1])
        self.assertEqual(self.api("POST", "/api/settings", {"speed": "max"})[0], 400)
        self.api("POST", "/api/settings", {"speed": "fast"})
        del fake.models[0]["supported_reasoning_levels"]  # never send a level the model doesn't list
        self.api("GET", "/api/models")
        self.explain()
        self.assertNotIn("reasoning", fake.bodies[-1])

    def test_errors_are_clear_and_never_retried(self):
        self.assertEqual(self.explain()[1][0]["error"]["code"], "not_signed_in")
        self.ready()
        cases = [(({"error": {"code": "subscription_sharing_user_not_eligible"}}, 403), "not_eligible"),
                 (({"error": {"code": "subscription_sharing_usage_limit_exceeded"}}, 429), "plan_limit"),
                 (({"error": {"code": "subscription_sharing_unsupported_capability"}}, 400), "unsupported"),
                 (({"error": {"code": "subscription_sharing_usage_unavailable"}}, 503), "unavailable"),
                 (({"detail": "nope"}, 401), "not_signed_in"), (({"detail": "region"}, 403), "not_eligible"),
                 (({"detail": "off"}, 503), "unavailable")]
        for error, code in cases:
            fake.api_error, before = error, len(fake.bodies)
            self.assertEqual(self.explain()[1][0]["error"]["code"], code)
            self.assertEqual(len(fake.bodies), before + 1)
        self.assertEqual(self.api("GET", "/api/status")[1]["used"], 0)

    def test_failures_inside_the_stream(self):
        self.ready()
        fake.stream_end = "subscription_sharing_usage_limit_exceeded"
        self.assertEqual(self.explain()[1][-1]["error"]["code"], "plan_limit")
        fake.stream_end = None
        self.assertEqual(self.explain()[1][-1]["error"]["code"], "interrupted")

    def test_offline_and_timeout(self):
        self.ready()
        real, silence = chatgpt.API_URL, chatgpt.STREAM_SILENCE
        try:
            chatgpt.API_URL = "http://127.0.0.1:1/v1"
            self.assertEqual(self.explain()[1][0]["error"]["code"], "offline")
            chatgpt.API_URL, chatgpt.STREAM_SILENCE, fake.piece_delay = real, 0.3, 1
            self.assertEqual(self.explain()[1][-1]["error"]["code"], "timeout")
        finally:
            chatgpt.API_URL, chatgpt.STREAM_SILENCE = real, silence

    def test_model_must_be_listed_and_read_images(self):
        self.sign_in()
        self.assertEqual([m["slug"] for m in self.api("GET", "/api/models")[1]["models"]], ["vision-one", "text-only"])
        self.assertEqual(self.explain()[1][0]["error"]["code"], "bad_model")
        self.assertEqual(self.api("POST", "/api/settings", {"model": "secret"})[1]["error"]["code"], "bad_model")
        self.api("POST", "/api/settings", {"model": "text-only"})
        self.assertEqual(self.explain()[1][0]["error"]["code"], "no_images")
        self.assertEqual(fake.bodies, [])

    def test_daily_limit_counts_circles_only(self):
        self.ready()
        self.api("POST", "/api/settings", {"limit": 2})
        self.explain()
        self.explain(turns=[{"role": "assistant", "text": "a"}, {"role": "user", "text": "b"}])
        self.assertEqual(self.api("GET", "/api/status")[1]["used"], 1)
        self.explain()
        self.assertEqual(self.explain()[1][0]["error"]["code"], "daily_limit")
        self.server.state.update(day="2020-01-01")
        self.assertEqual(self.explain()[0], 200)
        for bad in (0, -1, "5", True, 1001):
            self.assertEqual(self.api("POST", "/api/settings", {"limit": bad})[0], 400)

    def test_stop_closes_the_chatgpt_connection(self):
        self.ready()
        fake.piece_delay, fake.answer = 0.2, ["word "] * 100
        body = json.dumps({"image": PIXEL, "page": 1, "lang": "en"})
        sock = socket.create_connection(("127.0.0.1", self.port))
        head = "".join(f"{k}: {v}\r\n" for k, v in self.headers(Host=f"127.0.0.1:{self.port}").items())
        sock.sendall(f"POST /api/explain HTTP/1.1\r\n{head}Content-Length: {len(body)}\r\n\r\n{body}".encode())
        self.assertIn(b"200", sock.recv(4096))
        sock.close()
        self.assertTrue(fake.stream_closed.wait(3))


class Protection(Base):
    def test_other_websites_are_blocked(self):
        token = self.token
        ok = self.headers()
        bad = [{**ok, "Origin": "https://evil.example"}, {**ok, "Origin": "null"}, {**ok, "Host": "evil.example"},
               {**ok, "Host": f"localhost:{self.port}"}, {"X-Circle-Token": token},
               {**ok, "Sec-Fetch-Site": "cross-site"}]
        for headers in bad:
            self.assertEqual(self.raw("POST", "/api/auth/start", {}, headers)[0].status, 403, headers)
        self.assertEqual(self.raw("PUT", "/api/files/" + "0" * 64, {}, {"X-Circle-Token": token})[0].status, 403)
        self.assertEqual(self.raw("GET", "/api/status", headers={**ok, "Sec-Fetch-Site": "same-site"})[0].status, 403)
        self.assertEqual(self.raw("GET", "/", headers={"Host": "evil.example"})[0].status, 403)

    def test_a_shared_address_works_and_still_needs_a_login(self):
        public = "https://circle.example"
        shared = {"Host": "circle.example", "Origin": public}
        self.assertEqual(self.raw("GET", "/", headers=shared)[0].status, 403)  # off unless asked for
        self.server.origins.append(public)
        self.assertEqual(self.raw("GET", "/", headers=shared)[0].status, 200)
        self.assertEqual(self.raw("GET", "/api/status", headers=shared)[0].status, 401)
        self.assertEqual(self.raw("POST", "/api/settings", {}, self.headers(**shared))[0].status, 200)
        self.assertEqual(self.raw("POST", "/api/settings", {}, self.headers(**{**shared, "Origin": "https://evil.example"}))[0].status, 403)
        resp, raw = self.raw("POST", "/api/auth/start", {}, self.headers(**shared))
        self.assertEqual(json.loads(raw)["error"]["code"], "local_only")

    def test_everything_needs_a_login(self):
        file = "/api/files/" + "0" * 64
        for token in ("", "wrong"):
            headers = {"Origin": self.origin, "X-Circle-Token": token}
            for method, path in (("GET", "/api/status"), ("GET", "/api/models"), ("GET", "/api/devices"), ("GET", "/api/sync?since=0"),
                                 ("GET", "/api/files"), ("GET", file), ("PUT", file), ("POST", "/api/sync"), ("POST", "/api/explain"),
                                 ("POST", "/api/settings"), ("POST", "/api/devices/remove"), ("POST", "/api/auth/start"),
                                 ("POST", "/api/auth/disconnect")):
                self.assertEqual(self.raw(method, path, {}, headers)[0].status, 401, path)

    def test_localhost_moves_to_the_real_address(self):
        resp, _ = self.raw("GET", "/", headers={"Host": f"localhost:{self.port}"})
        self.assertEqual((resp.status, resp.getheader("Location")), (303, self.origin + "/"))

    def test_only_web_files_are_served(self):
        for path in ("/../server/app.py", "/%2e%2e/server/app.py", "/vendor/", "/nothing", "/auth/x"):
            self.assertEqual(self.raw("GET", path)[0].status, 404, path)
        resp, _ = self.raw("GET", "/vendor/pdfjs/pdf.min.mjs")
        self.assertEqual(resp.getheader("Content-Type"), "text/javascript")
        self.assertIn("frame-ancestors 'none'", resp.getheader("Content-Security-Policy"))

    def test_bad_input(self):
        for body in ([], {"image": "https://evil.example/x.png", "page": 1, "lang": "ar"},
                     {"image": PIXEL, "page": 1, "lang": "fr"}, {"image": PIXEL, "page": "1", "lang": "ar"},
                     {"image": PIXEL, "page": 1, "lang": "ar", "turns": [{"role": "system", "text": "x"}]}):
            self.assertEqual(self.raw("POST", "/api/explain", body, self.headers())[0].status, 400, body)
        resp, _ = self.raw("POST", "/api/explain", None, self.headers(**{"Content-Length": "999999999"}))
        self.assertEqual(resp.status, 413)

    def test_tokens_never_reach_the_browser_or_the_log(self):
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(out):
            seen = self.sign_in()
            self.api("POST", "/api/settings", {"model": "vision-one"})
            for path in ("/api/status", "/api/models"):
                seen += self.raw("GET", path, headers=self.headers())[1].decode()
            seen += json.dumps(self.explain()[1]) + self.api("POST", "/api/auth/start", {})[1]["url"]
        for secret in ("access-0", "refresh-0", "eyJ"):
            self.assertNotIn(secret, seen)
        self.assertEqual(out.getvalue(), "")


class Login(Base):
    PASSWORD = "correct horse"

    def post(self, path, **body):
        resp, raw = self.raw("POST", path, body, {"Origin": self.origin, "User-Agent": "Mozilla (Linux; Android 15)"})
        return resp.status, json.loads(raw)

    def choose(self):
        return self.post("/api/setup", key=self.server.state.setup, password=self.PASSWORD)[1]["token"]

    def test_only_the_terminal_link_can_choose_the_password_and_only_once(self):
        key = self.server.state.setup
        self.assertIn(key, self.server.link())
        for guess in ("", "guess"):
            self.assertEqual(self.post("/api/setup", key=guess, password=self.PASSWORD)[0], 403)
        self.assertEqual(self.post("/api/login", password="")[1]["error"]["code"], "no_password")
        self.assertEqual(self.post("/api/setup", key=key, password="short")[0], 400)
        self.token = self.choose()
        self.assertEqual(self.api("GET", "/api/status")[0], 200)
        for again in (key, ""):
            self.assertEqual(self.post("/api/setup", key=again, password="another password")[0], 403)
        self.assertNotIn("setup", self.server.link())

    def test_login_survives_a_restart_and_secrets_are_not_stored(self):
        self.token = self.choose()
        self.server.shutdown()
        self.server.server_close()
        token = self.token
        self.boot()
        self.assertEqual(self.raw("GET", "/api/status", headers={"X-Circle-Token": token})[0].status, 200)
        self.assertEqual(self.post("/api/login", password=self.PASSWORD)[0], 200)
        self.assertEqual(self.post("/api/login", password="wrong")[1]["error"]["code"], "wrong_password")
        for file in self.config.glob("circle.db*"):
            self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)
            for secret in (self.PASSWORD, token):
                self.assertNotIn(secret.encode(), file.read_bytes())

    def test_guessing_is_stopped_without_locking_out_the_computer(self):
        self.choose()
        state = self.server.state
        with mock.patch.object(state.db, "password_is", lambda p: p == self.PASSWORD):
            for code in ["wrong_password"] * app.WRONG_PASSWORDS + ["too_many"]:
                with self.assertRaises(chatgpt.ApiError) as caught:
                    state.check_password("guess", True)
                self.assertEqual(caught.exception.code, code)
            with self.assertRaises(chatgpt.ApiError):
                state.check_password(self.PASSWORD, True)
            state.check_password(self.PASSWORD, False)

    def test_devices_can_be_logged_out_and_the_password_reset(self):
        tablet = self.choose()
        _, reply = self.api("GET", "/api/devices")
        self.assertEqual([(d["name"], d["this"]) for d in reply["devices"]], [("Android", False), ("Test", True)])
        self.api("POST", "/api/devices/remove", {"id": reply["devices"][0]["id"]})
        self.assertEqual(self.raw("GET", "/api/status", headers={"X-Circle-Token": tablet})[0].status, 401)
        self.assertEqual(self.api("GET", "/api/status")[0], 200)
        self.server.state.reset_password()
        self.assertEqual(self.api("GET", "/api/status")[0], 401)
        self.choose()


class Library(Base):
    def push(self, *changes):
        return self.api("POST", "/api/sync", {"changes": [{"store": s, "id": i, "value": v} for s, i, v in changes]})

    def pull(self, since=0):
        return self.api("GET", f"/api/sync?since={since}")[1]

    def test_changes_are_numbered_and_deletions_remembered(self):
        self.assertEqual(self.push(("marks", "a", {"id": "a", "note": "ملاحظة"}), ("marks", "b", {"id": "b"}))[1], {"before": 0, "seq": 2})
        self.push(("marks", "a", None))
        self.push(("marks", "b", {"id": "b", "new": 1}))
        self.assertEqual([(i["id"], i["value"]) for i in self.pull()["items"]], [("a", None), ("b", {"id": "b", "new": 1})])
        reply = self.pull(3)
        self.assertEqual(([i["id"] for i in reply["items"]], reply["seq"], reply["last"]), (["b"], 4, 4))
        self.assertEqual(self.pull(4)["items"], [])

    def test_a_large_library_comes_in_parts(self):
        self.server.state.db.save([("circles", str(n), {"id": str(n), "crop": "x" * 1_500_000}) for n in range(7)])
        seen, seq, parts = [], 0, 0
        while True:
            reply = self.pull(seq)
            seen += [i["id"] for i in reply["items"]]
            seq, parts = reply["seq"], parts + 1
            if seq >= reply["last"]:
                break
        self.assertEqual((seen, parts), ([str(n) for n in range(7)], 3))

    def test_bad_changes_are_refused_whole(self):
        good = ("marks", "a", {"id": "a"})
        for bad in (("files", "a", {"id": "a"}), ("docs", "../x", None), ("marks", "a", {"id": "b"}), ("marks", "a", [])):
            self.assertEqual(self.push(good, bad)[0], 400, bad)
        self.assertEqual(self.api("GET", "/api/sync?since=x")[0], 400)
        self.assertEqual(self.pull()["items"], [])

    def test_pdfs(self):
        data = b"%PDF-1.7 " + bytes(3_000_000)
        name = hashlib.sha256(data).hexdigest()

        def send(method, path, body=None):
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
            conn.request(method, path, body, self.headers())
            resp = conn.getresponse()
            result = resp.status, resp.read()
            conn.close()
            return result
        self.assertEqual(send("PUT", "/api/files/" + "0" * 64, data)[0], 400)  # damaged on the way
        self.assertEqual(self.api("GET", "/api/files")[1], {"files": []})
        self.assertEqual(send("GET", f"/api/files/{name}")[0], 404)
        self.assertEqual(send("PUT", f"/api/files/{name}", data)[0], 200)
        self.assertEqual(self.api("GET", "/api/files")[1], {"files": [name]})
        self.assertEqual(send("GET", f"/api/files/{name}"), (200, data))
        self.push(("docs", name, None))
        self.assertEqual(list(self.server.state.db.files.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
