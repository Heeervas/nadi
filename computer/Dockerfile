# Nadi's shared computer: every computer bot works here, each in bots/<id>, with shared/ for work they share, on one
# real desktop (a window manager, a session bus) with one ordinary Chromium on it: the owner uses it there by hand, and
# bots reach it over DevTools while they work, a tab each. Pi's tools reach the computer through pi-env's daemon over
# `docker exec -i`.
#
# Adapted from rakazo's infra/sandboxes/computer/Dockerfile (Apache-2.0, see LICENSE-rakazo): its tool set, the pinned
# and checksummed uv and gh downloads, the UTF-8 locale, uv's folders in the home, and restoring ~/.local/bin on PATH.
# Also from rakazo: fluxbox and dbus for a real desktop, WebGL on SwiftShader, and the browser's launcher (nadi-browser).
# hsetroot paints the desktop: without a wallpaper setter, fluxbox shows an error box at every start. tzdata: the
# computer keeps the owner's time zone (TZ, set when the container is made), its clock and its browser's both.
# Changed for Nadi: no VNC/noVNC stack (the owner sees the desktop through xdotool and scrot); tini as PID 1 so finished
# processes are reaped; pi-env's daemon (put beside this file by the build) at /opt/pi-env/pi-env.
# Homebrew: its prefix (/home/linuxbrew, a volume of its own) belongs to the Nadi user, so brew installs without sudo, and
# build-essential and file are what it needs on Linux; its bin/ is on PATH after the system's, so it adds tools
# without shadowing Debian's. ffmpeg from Debian, for audio and video work.
# fonts-thai-tlwg: Thai pages in the browser show their words, not boxes (rakazo ddcceff94).
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS base
RUN apt-get update && apt-get install -y --no-install-recommends \
    tini \
    tzdata \
    xvfb \
    fluxbox \
    dbus-x11 \
    hsetroot \
    xdotool \
    x11-utils \
    at-spi2-core \
    python3-pyatspi \
    libatk-adaptor \
    scrot \
    xterm \
    chromium \
    fonts-liberation \
    fonts-dejavu-core \
    fonts-noto-cjk \
    fonts-thai-tlwg \
    fonts-noto-color-emoji \
    ca-certificates \
    procps \
    libatomic1 \
    bash \
    curl \
    wget \
    git \
    jq \
    ripgrep \
    fd-find \
    openssh-client \
    unzip \
    zip \
    xz-utils \
    sqlite3 \
    python3 \
    python3-dev \
    python3-venv \
    python-is-python3 \
    python3-openpyxl \
    poppler-utils \
    pandoc \
    ffmpeg \
    imagemagick \
    build-essential \
    file \
  && rm -rf /var/lib/apt/lists/* \
  && ln -s /usr/bin/fdfind /usr/local/bin/fd \
  && groupadd --gid 1000 nadi \
  && useradd --uid 1000 --gid nadi --create-home --shell /bin/bash nadi \
  && install -d -o nadi -g nadi /home/linuxbrew
ARG TARGETARCH
ARG UV_VERSION=0.12.19
RUN set -eux; \
  case "$TARGETARCH" in \
    amd64) uv_arch=x86_64; uv_sha256=23bf5552d220e0842b65c862097b2ebaeba0064b74eda5e565e77fd25969d8c8 ;; \
    arm64) uv_arch=aarch64; uv_sha256=0804e9b164c64b6914182d5920c08551958a095986f10a3731056df701126436 ;; \
    *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
  esac; \
  archive="$(mktemp)"; \
  curl -fsSL "https://releases.astral.sh/github/uv/releases/download/${UV_VERSION}/uv-${uv_arch}-unknown-linux-gnu.tar.gz" -o "$archive"; \
  echo "$uv_sha256  $archive" | sha256sum -c -; \
  tar -xzf "$archive" -C /usr/local/bin --strip-components=1 "uv-${uv_arch}-unknown-linux-gnu/uv" "uv-${uv_arch}-unknown-linux-gnu/uvx"; \
  rm -f "$archive"; \
  uv --version
ARG GH_VERSION=2.100.0
RUN set -eux; \
  case "$TARGETARCH" in \
    amd64) gh_arch=amd64; gh_sha256=e4d4bb4498e8d007abe545b6568926793ace1b6447da598294a610018cb164be ;; \
    arm64) gh_arch=arm64; gh_sha256=ea4e7a581a32ccad6cc7923cb1576ac5859ba4b9a16ab22eb8f8a96e78e2e961 ;; \
    *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
  esac; \
  archive="$(mktemp)"; \
  curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${gh_arch}.tar.gz" -o "$archive"; \
  echo "$gh_sha256  $archive" | sha256sum -c -; \
  tar -xzf "$archive" -C /usr/local/bin --strip-components=2 "gh_${GH_VERSION}_linux_${gh_arch}/bin/gh"; \
  rm -f "$archive"; \
  gh --version
# SHA-256 pins from https://nodejs.org/dist/v26.15.1/SHASUMS256.txt
ARG NODE_VERSION=26.15.1
RUN set -eux; \
  case "$TARGETARCH" in \
    amd64) node_arch=x64; node_sha256=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae ;; \
    arm64) node_arch=arm64; node_sha256=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420 ;; \
    *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
  esac; \
  archive="$(mktemp)"; \
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" -o "$archive"; \
  echo "$node_sha256  $archive" | sha256sum -c -; \
  tar -xJf "$archive" -C /usr/local --strip-components=1 --no-same-owner; \
  rm -f "$archive"; \
  node --version

FROM base AS camofox
WORKDIR /opt/nadi/camofox-source
COPY camofox-source/extensions/camofox/dependencies.ts extensions/camofox/
COPY camofox-source/extensions/camofox/installer/ extensions/camofox/installer/
COPY camofox-source/extensions/camofox/computer/bake.ts extensions/camofox/computer/
COPY src/npm-cli.ts /opt/nadi/npm-cli.ts
RUN node extensions/camofox/computer/bake.ts && chmod -R go-w /opt/nadi/camofox

FROM base AS camofox-source
WORKDIR /opt/nadi/camofox-source
COPY camofox-source/ ./
RUN rm -rf extensions/camofox/installer extensions/camofox/computer/bake.ts \
  && chmod -R go-w /opt/nadi/camofox-source

FROM base AS with-apt
COPY --chmod=755 install-image-packages.sh /opt/nadi/install-image-packages
COPY image-packages/ /opt/nadi/image-packages/
RUN /usr/bin/env -i /opt/nadi/install-image-packages apt

FROM with-apt AS image-tools
RUN install -d -o nadi -g nadi /opt/nadi/image-tools
USER 1000:1000
RUN /usr/bin/env -i /opt/nadi/install-image-packages user

FROM with-apt
ARG TARGETARCH
# Official Homebrew 7.0.17 release commit. Keep its license/notices and portable Ruby checksum data.
# Seed only the exercised Linux bottle target, outside the mounted prefix, without populating the volume.
RUN set -eu; if [ "$TARGETARCH" = amd64 ]; then \
    curl -fsSL --max-time 90 https://codeload.github.com/Homebrew/brew/tar.gz/f0d978b35cf8803c7f3ac877e051949767470cd1 -o /tmp/homebrew.tar.gz; \
    echo '4669c30d232a66a8955405b5dd2af17cca12928b97a74edae9585a0cacae155e  /tmp/homebrew.tar.gz' | sha256sum -c -; \
    mkdir /opt/nadi/homebrew-seed; \
    tar -xzf /tmp/homebrew.tar.gz --no-same-owner --strip-components=1 -C /opt/nadi/homebrew-seed; \
    printf '%s\n' 7.0.17 >/opt/nadi/homebrew-seed/.nadi-seed-release; \
    rm /tmp/homebrew.tar.gz; \
  fi
COPY --from=camofox --chown=0:0 /opt/nadi/camofox /opt/nadi/camofox
COPY --from=camofox-source --chown=0:0 /opt/nadi/camofox-source /opt/nadi/camofox-source
COPY --chmod=644 camofox-policy.json /opt/nadi/camofox/camoufox/distribution/policies.json
COPY --chmod=755 nadi-camofox-worker /usr/local/bin/nadi-camofox-worker
RUN sed -i 's/\r$//' /usr/local/bin/nadi-camofox-worker
COPY --from=image-tools --chown=0:0 /opt/nadi/image-tools /opt/nadi/image-tools
COPY --chmod=755 nadi-packages.py /opt/nadi/nadi-packages
RUN ln -s /opt/nadi/nadi-packages /usr/local/bin/nadi-packages \
  && printf 'node %s\nuv %s\ngh %s\n' "$NODE_VERSION" "$UV_VERSION" "$GH_VERSION" >/opt/nadi/toolchain
RUN chmod -R go-w /opt/nadi/image-tools
ENV LANG=C.UTF-8 \
    DISPLAY=:100 \
    HOME=/home/nadi \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/nadi/image-tools/npm/node_modules/.bin:/opt/nadi/image-tools/python/bin:/home/nadi/.local/share/nadi-packages/bin:/home/nadi/.local/share/nadi-packages/uv-bin:/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin:/home/nadi/.local/bin \
    UV_TOOL_DIR=/home/nadi/.local/share/uv/tools \
    UV_TOOL_BIN_DIR=/home/nadi/.local/bin \
    UV_PYTHON_INSTALL_DIR=/home/nadi/.local/share/uv/python \
    UV_CACHE_DIR=/home/nadi/.cache/uv
COPY --chmod=755 pi-env /opt/pi-env/pi-env
COPY --chmod=755 start.sh /opt/nadi/start.sh
COPY --chown=0:0 app-home/ /opt/nadi/app-home/
COPY --chown=0:0 app-skills/ /opt/nadi-app-skills/
COPY --chown=0:0 nadi-skills/ /opt/nadi-skills/
# Images built before the context kept folder modes had 0700 folders here; a changed recipe rebuilds them.
RUN chmod -R a+rX /opt/nadi/app-home /opt/nadi-app-skills /opt/nadi-skills
COPY --chmod=755 cdp-bridge.py /opt/nadi/cdp-bridge.py
COPY --chmod=755 desktop-tree.py /opt/nadi/desktop-tree.py
COPY --chmod=755 nadi-browser /usr/local/bin/nadi-browser
COPY fluxbox/ /etc/nadi/fluxbox/
COPY --chmod=644 profile.d/homebrew.sh /etc/profile.d/homebrew.sh
# No save-password, address, or card prompts over the page: bots sign in with cookies brought from the owner's own
# browser, and the bubbles only covered what they look at (rakazo 9da068ea7). The folder first, so it stays traversable.
RUN mkdir -p /etc/chromium/policies/managed
COPY --chmod=644 browser-policy.json /etc/chromium/policies/managed/nadi-browser.json
# Strip CR so the shebang works even from a CRLF checkout (rakazo does the same).
RUN sed -i 's/\r$//' /opt/nadi/start.sh /opt/nadi/cdp-bridge.py /opt/nadi/desktop-tree.py /usr/local/bin/nadi-browser /etc/profile.d/homebrew.sh
# Chats made before the rename keep /home/noid as their working folder.
RUN ln -s /home/nadi /home/noid
LABEL nadi.computer.camofox="1"
USER 1000:1000
WORKDIR /home/nadi
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/opt/nadi/start.sh"]
