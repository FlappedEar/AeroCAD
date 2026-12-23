# SPDX-License-Identifier: GPL-3.0-or-later
"""Failures the browser can act on: an HTTP status, a stable code and a message."""


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra):
        super().__init__(message)
        self.status = status
        self.body = {"error": {"code": code, "message": message, **extra}}


def not_found(what: str) -> ApiError:
    return ApiError(404, "not_found", f"{what} not found")
