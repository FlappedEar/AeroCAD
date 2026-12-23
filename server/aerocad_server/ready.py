# SPDX-License-Identifier: GPL-3.0-or-later
"""Health check of the container: asks the running server whether it is ready."""

import os
import sys
import urllib.error
import urllib.request
from urllib.parse import urlsplit


def main() -> int:
    host = urlsplit(os.environ["AEROCAD_ORIGINS"].split(",")[0]).netloc
    url = f"http://127.0.0.1:{os.environ.get('AEROCAD_PORT', '8796')}/api/ready"
    try:
        with urllib.request.urlopen(
            urllib.request.Request(url, headers={"Host": host}), timeout=15
        ) as answer:
            print(answer.read().decode())
            return 0
    except (urllib.error.URLError, OSError) as e:
        print(e)
        return 1


if __name__ == "__main__":
    sys.exit(main())
