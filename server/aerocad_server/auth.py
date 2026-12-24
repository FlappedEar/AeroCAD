# SPDX-License-Identifier: GPL-3.0-or-later
"""One operator, one password. Only a scrypt hash is stored; the cookie is a random token.

python -m aerocad_server.auth <file>     reads a password from stdin and writes its hash (- prints it)
"""

import hashlib
import hmac
import os
import secrets
import sys
import time
from pathlib import Path

from .errors import ApiError
from .store import Store

COOKIE = "aerocad_session"
LIFETIME = 30 * 24 * 3600
_COST = {"n": 2**15, "r": 8, "p": 1, "maxmem": 64 * 1024 * 1024}


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    return f"scrypt${salt.hex()}${hashlib.scrypt(password.encode(), salt=salt, **_COST).hex()}"


def check_password(password: str, stored: str) -> bool:
    try:
        kind, salt, digest = stored.strip().split("$")
        expected = bytes.fromhex(digest)
        actual = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), **_COST)
    except ValueError:
        return False
    return kind == "scrypt" and hmac.compare_digest(actual, expected)


class Auth:
    def __init__(self, password_file: Path | None, store: Store, required: bool = True):
        self.required = required
        if required and (password_file is None or not password_file.is_file()):
            raise RuntimeError("AEROCAD_PASSWORD_FILE must name the operator's password hash")
        self._stored = password_file.read_text() if required else ""
        self._store = store
        self._failures: list[float] = []

    def _key(self, token: str) -> str:
        """Depends on the password, so a new password logs every browser out."""
        return hmac.new(self._stored.encode(), token.encode(), "sha256").hexdigest()

    def login(self, password: str) -> str:
        now = time.time()
        self._failures = [t for t in self._failures if now - t < 60]
        if len(self._failures) >= 10:
            raise ApiError(429, "too_many_attempts", "Too many attempts. Try again in a minute")
        if not check_password(password, self._stored):
            self._failures.append(now)
            raise ApiError(401, "wrong_password", "Wrong password")
        token = secrets.token_urlsafe(32)
        with self._store.transaction() as db:
            db.execute("DELETE FROM logins WHERE expires < ?", (now,))
            db.execute("INSERT INTO logins VALUES(?,?)", (self._key(token), now + LIFETIME))
        return token

    def valid(self, token: str | None) -> bool:
        if not self.required:
            return True
        if not token:
            return False
        row = self._store.db.execute(
            "SELECT expires FROM logins WHERE token = ?", (self._key(token),)
        ).fetchone()
        return row is not None and row["expires"] > time.time()

    def logout(self, token: str | None) -> None:
        if token:
            self._store.db.execute("DELETE FROM logins WHERE token = ?", (self._key(token),))


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: python -m aerocad_server.auth <file>   (password on stdin)", file=sys.stderr)
        return 2
    password = sys.stdin.readline().rstrip("\r\n")
    if len(password) < 12:
        print("The password needs at least 12 characters", file=sys.stderr)
        return 1
    if sys.argv[1] == "-":
        print(hash_password(password))
        return 0
    fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(hash_password(password) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
