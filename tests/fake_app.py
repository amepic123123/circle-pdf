"""Run Circle against the fake OpenAI server, for browser tests.

Prints one JSON line with the address, then reads commands on stdin: JSON objects whose keys are set on the fake.
"""
import json
import sys
import tempfile
import threading
import time

from fake_openai import FakeOpenAI
import app

fake = FakeOpenAI()
fake.patch()
with tempfile.TemporaryDirectory() as config:
    server = app.Server(0, config + "/circle")
    threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True).start()
    print(json.dumps({"url": app.link(server.server_port, config + "/circle")}), flush=True)
    for line in sys.stdin:
        for key, value in json.loads(line).items():
            if key == "expire":
                auth = server.state.auth
                auth._save({**auth.data, "expires_at": time.time() - 1})
            elif key == "new_session":  # what a page sees after the server restarts
                server.state.session = "restarted"
            elif key != "report":
                setattr(fake, key, tuple(value) if isinstance(value, list) and key == "api_error" else value)
        print(json.dumps({"requests": len(fake.bodies), "refreshes": fake.refreshes,
                          "last": fake.bodies[-1] if fake.bodies else None}), flush=True)
