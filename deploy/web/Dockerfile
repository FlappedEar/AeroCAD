# SPDX-License-Identifier: GPL-3.0-or-later
# AeroCAD Web: gateway, engine and browser client in one image, linux/amd64.
# Built by deploy/web/bundle from a clean commit; see docs/web/deployment.md.

FROM --platform=$BUILDPLATFORM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY src/app/icons /src/src/app/icons
COPY web ./
RUN npm run build

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS engine
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates g++ cmake ninja-build ccache nlohmann-json3-dev libpugixml-dev libtbb-dev \
      libocct-data-exchange-dev libocct-modeling-algorithms-dev libocct-foundation-dev \
      libocct-modeling-data-dev libocct-ocaf-dev libocct-visualization-dev \
      python3 python3-venv
WORKDIR /src
COPY server/requirements.lock ./
RUN python3 -m venv /app/venv && /app/venv/bin/pip install --no-cache-dir --require-hashes --only-binary :all: -r requirements.lock
COPY CMakeLists.txt CMakePresets.json LICENSE ./
COPY cmake cmake
COPY third_party third_party
COPY src src
RUN --mount=type=cache,target=/root/.cache/ccache \
    cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DAEROCAD_BUILD_APP=OFF -DAEROCAD_BUILD_TESTS=OFF \
      -DAEROCAD_WARNINGS_AS_ERRORS=ON -DCMAKE_CXX_COMPILER_LAUNCHER=ccache \
 && cmake --build build --target aerocad_worker aerocad_cmd \
 && mkdir -p /app/bin && cp build/bin/aerocad-worker build/bin/aerocad-cmd /app/bin/ && strip /app/bin/*

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 tini libpugixml1v5 libtbb12 \
      libocct-data-exchange-7.6t64 libocct-modeling-algorithms-7.6t64 libocct-foundation-7.6t64 \
      libocct-modeling-data-7.6t64 libocct-ocaf-7.6t64 \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --user-group --home-dir /nonexistent --shell /usr/sbin/nologin aerocad
COPY --from=engine /app /app
COPY server/aerocad_server /app/server/aerocad_server
COPY --from=web /src/web/dist /app/web
COPY LICENSE /app/LICENSE
COPY tests/data/models/dome_scan.stl /app/fixture/dome_scan.stl
RUN ! ldd /app/bin/aerocad-worker | grep "not found"
ENV PYTHONPATH=/app/server PYTHONDONTWRITEBYTECODE=1 PATH=/app/venv/bin:/usr/bin:/bin
USER 10001:10001
WORKDIR /app/server
ENTRYPOINT ["tini", "--"]
CMD ["python", "-m", "aerocad_server"]
EXPOSE 8796

# The gateway's tests on the files that go into the image, with the Linux-only limits.
FROM runtime AS check
USER root
COPY --from=engine /etc/ssl/certs /etc/ssl/certs
RUN apt-get update && apt-get install -y --no-install-recommends procps perl restic rclone
RUN /app/venv/bin/pip install --no-cache-dir pytest httpx
COPY web/tests/box.brep /check/web/tests/box.brep
COPY server/pyproject.toml /check/server/pyproject.toml
COPY server/tests /check/server/tests
COPY tests/data/models /check/tests/data/models
COPY deploy/web/backup /check/deploy/web/backup
COPY deploy/web/aerocad_release.py deploy/web/solver.sh deploy/web/install.sh /check/deploy/web/
USER 10001:10001
WORKDIR /check/server
ENV AEROCAD_WORKER=/app/bin/aerocad-worker
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests"]

# Last, so that the commit changes nothing above it and layers are reused between releases.
FROM runtime AS release
ARG COMMIT
ARG COMMIT_TIME
USER root
RUN test -n "$COMMIT" && printf '{"commit":"%s","committed":"%s"}\n' "$COMMIT" "$COMMIT_TIME" > /app/build.json
USER 10001:10001
LABEL org.opencontainers.image.revision=$COMMIT org.opencontainers.image.source=https://github.com/FlappedEar/AeroCAD \
      org.opencontainers.image.licenses=GPL-3.0-or-later
