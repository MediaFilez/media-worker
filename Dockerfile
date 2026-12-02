FROM node:22-trixie-slim@sha256:f0960f8dc047f358e3fb428f36ccba21732194fa5f0cac849f401e63e62fb9e6 AS node
FROM ubuntu:26.04@sha256:2431ef40ba297198424288808116592542a461063c4abe97e2bbe048582b8d49 AS ubuntu

FROM ubuntu AS ffmpeg
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential nasm pkg-config xz-utils \
        libgnutls28-dev libmp3lame-dev libopus-dev libvpx-dev libwebp-dev libx264-dev libx265-dev \
        libvorbis-dev libdav1d-dev zlib1g-dev liblzma-dev libbz2-dev
# SHA-256 from the FFmpeg 9.1 release archive verified with the upstream signing key.
ADD --checksum=sha256:1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433 https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz /tmp/ffmpeg-9.1.tar.xz
WORKDIR /src
RUN tar -xJf /tmp/ffmpeg-9.1.tar.xz --strip-components=1
RUN ./configure --prefix=/opt/ffmpeg --disable-autodetect --disable-doc --disable-debug --disable-ffplay \
        --enable-gpl --enable-gnutls --enable-libmp3lame --enable-libopus --enable-libvpx --enable-libwebp \
        --enable-libx264 --enable-libx265 --enable-libvorbis --enable-libdav1d --enable-zlib --enable-lzma --enable-bzlib \
    && make -j"$(nproc)" \
    && make install

FROM node AS build
WORKDIR /app
COPY --from=ffmpeg /opt/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg
ENV FFMPEG_BIN=/usr/local/bin/ffmpeg \
    YOUTUBE_DL_SKIP_DOWNLOAD=true
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 \
    && ln -s /usr/bin/python3 /usr/local/bin/python \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@11.25.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json .prettierrc ./
COPY src ./src
RUN pnpm run build && pnpm prune --prod
# Keep the JavaScript fallback package pointed at the verified system FFprobe.
RUN find node_modules/.pnpm -type f -path '*/node_modules/@ffprobe-installer/*/ffprobe' \
    -exec ln -sf /usr/local/bin/ffprobe '{}' \;

FROM ubuntu AS runtime
ARG GALLERY_DL_VERSION=1.32.17
ARG YT_DLP_VERSION=2026.11.23
ARG CURL_CFFI_VERSION=0.17.0

RUN apt-get update && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends ca-certificates libgnutls30t64 libmp3lame0 libopus0 libvpx12 \
        libwebp7 libwebpmux3 libx264-165 libx265-215 libvorbisenc2 libvorbis0a libdav1d7 zlib1g liblzma5 libbz2-1.0 \
        python3 python3-venv \
    && python3 -m venv /opt/media-tools \
    && /opt/media-tools/bin/pip install --no-cache-dir \
        "gallery-dl==${GALLERY_DL_VERSION}" \
        "yt-dlp[default,curl-cffi]==${YT_DLP_VERSION}" \
        "curl-cffi==${CURL_CFFI_VERSION}" \
    && /opt/media-tools/bin/pip check \
    && /opt/media-tools/bin/pip uninstall -y pip \
    && apt-get purge -y python3-venv \
    && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s /opt/media-tools/bin/gallery-dl /usr/local/bin/gallery-dl \
    && ln -s /opt/media-tools/bin/yt-dlp /usr/local/bin/yt-dlp
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=ffmpeg /opt/ffmpeg/bin/ffmpeg /opt/ffmpeg/bin/ffprobe /usr/local/bin/

WORKDIR /app
ENV NODE_ENV=production \
    FFMPEG_PATH=/usr/local/bin/ffmpeg \
    FFPROBE_PATH=/usr/local/bin/ffprobe \
    FFMPEG_BIN=/usr/local/bin/ffmpeg \
    GALLERY_DL_PATH=/usr/local/bin/gallery-dl \
    YTDLP_PATH=/usr/local/bin/yt-dlp
COPY --from=build /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY scripts/healthcheck.mjs ./scripts/healthcheck.mjs

RUN mkdir -p /data/storage /data/temp && chown -R 1000:1000 /data
USER 1000:1000
ENV WORKER_STORAGE_DIR=/data/storage \
    WORKER_TEMP_DIR=/data/temp

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 CMD ["node", "scripts/healthcheck.mjs"]
ENTRYPOINT ["node", "dist/queue-worker.js"]
