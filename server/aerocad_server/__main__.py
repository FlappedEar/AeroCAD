# SPDX-License-Identifier: GPL-3.0-or-later
import logging
import os

import uvicorn

from .app import create_app
from .config import Settings

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
uvicorn.run(
    create_app(Settings.from_env()),
    host=os.environ.get("AEROCAD_BIND", "127.0.0.1"),
    port=int(os.environ.get("AEROCAD_PORT", "8796")),
    log_config=None,
    access_log=False,
    server_header=False,
    ws_max_size=4096,
    timeout_graceful_shutdown=20,
)
