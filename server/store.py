"""What the server keeps: small JSON files and the library database, all private to this user."""
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import threading
import time
from pathlib import Path


class JsonFile:
    """Replaced atomically on every save."""

    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(self.path.parent, 0o700)

    def load(self):
        try:
            data = json.loads(self.path.read_text("utf-8"))
        except FileNotFoundError:
            return {}
        except ValueError:
            # Keep the damaged file for inspection instead of silently overwriting it.
            os.replace(self.path, self.path.with_suffix(".damaged"))
            return {}
        return data if isinstance(data, dict) else {}

    def save(self, data):
        tmp = self.path.with_name(f".{self.path.name}.{secrets.token_hex(6)}")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=1)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise


class Database:
    """The library: logged-in devices, and the newest version of everything the student made.

    Every change gets the next number, so a device only asks for what came after the last number it saw.
    """

    def __init__(self, folder):
        self.files = Path(folder) / "files"
        self.files.mkdir(parents=True, exist_ok=True, mode=0o700)
        path = Path(folder) / "circle.db"
        os.close(os.open(path, os.O_WRONLY | os.O_CREAT, 0o600))  # private from the start
        self.lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.executescript("""
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS devices (id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
                created INTEGER NOT NULL, seen INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS items (store TEXT NOT NULL, id TEXT NOT NULL, value TEXT, seq INTEGER NOT NULL UNIQUE,
                PRIMARY KEY (store, id));
        """)
        with self.lock, self.db:
            self.db.execute("INSERT OR IGNORE INTO info VALUES ('id', ?)", (secrets.token_hex(8),))
        self.id = self.info("id")

    def close(self):
        with self.lock:
            self.db.close()

    def rows(self, sql, *args):
        with self.lock:
            return self.db.execute(sql, args).fetchall()

    def run(self, sql, *args):
        with self.lock, self.db:
            return self.db.execute(sql, args).lastrowid

    def info(self, key):
        found = self.rows("SELECT value FROM info WHERE key = ?", key)
        return found[0][0] if found else ""

    # ------------------------------------------------------------ password and devices

    @staticmethod
    def _hash(password, salt):
        return hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=2**15, r=8, p=1, maxmem=2**26).hex()

    def set_password(self, password):
        salt = secrets.token_hex(16)
        self.run("INSERT OR REPLACE INTO info VALUES ('password', ?)", f"{salt}:{self._hash(password, salt)}")

    def password_is(self, password):
        salt, _, good = self.info("password").partition(":")
        return bool(good) and hmac.compare_digest(self._hash(password, salt), good)

    def forget_password(self):
        with self.lock, self.db:
            self.db.execute("DELETE FROM info WHERE key = 'password'")
            self.db.execute("DELETE FROM devices")

    @staticmethod
    def _digest(token):
        return hashlib.sha256(token.encode()).hexdigest()  # a stolen database can't be used to log in

    def add_device(self, name):
        token, now = secrets.token_urlsafe(32), int(time.time())
        self.run("INSERT INTO devices (token, name, created, seen) VALUES (?, ?, ?, ?)", self._digest(token), name, now, now)
        return token

    def device(self, token):
        """The id of the logged-in device that has this token, or None."""
        found = self.rows("SELECT id, seen FROM devices WHERE token = ?", self._digest(token))
        if not found:
            return None
        if time.time() - found[0][1] > 60:
            self.run("UPDATE devices SET seen = ? WHERE id = ?", int(time.time()), found[0][0])
        return found[0][0]

    # ------------------------------------------------------------ library

    def last(self):
        return self.rows("SELECT COALESCE(MAX(seq), 0) FROM items")[0][0]

    def save(self, changes):
        """Stores [(store, id, value or None)] together. Returns the last number before and after."""
        with self.lock, self.db:
            self.db.execute("BEGIN IMMEDIATE")
            before = seq = self.db.execute("SELECT COALESCE(MAX(seq), 0) FROM items").fetchone()[0]
            for store, id, value in changes:
                seq += 1
                # A deleted item stays as an empty row, so other devices learn that it is gone.
                self.db.execute("INSERT OR REPLACE INTO items VALUES (?, ?, ?, ?)",
                                (store, id, None if value is None else json.dumps(value, ensure_ascii=False), seq))
        for store, id, value in changes:
            if store == "docs" and value is None:
                (self.files / id).unlink(missing_ok=True)
        return before, seq

    def since(self, seq, limit=4_000_000):
        """Changes after number `seq`, oldest first, about `limit` characters at a time."""
        items, size = [], 0
        with self.lock:
            for store, id, value, number in self.db.execute(
                    "SELECT store, id, value, seq FROM items WHERE seq > ? ORDER BY seq", (seq,)):
                items.append({"store": store, "id": id, "value": value and json.loads(value)})
                seq, size = number, size + len(value or "")
                if size > limit:
                    break
        return items, seq
