# One image: API, web UI and preview server in a single Node process (CLAUDE.md rule 1).

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    PREVIEW_PORT=8081 \
    DATA_DIR=/data
WORKDIR /app
# Tools that read text out of uploads for search: pdftotext/pdftoppm for PDFs, Tesseract
# for OCR of scans and images, ffmpeg to pull the audio track for transcription.
RUN apt-get update \
 && apt-get install -y --no-install-recommends poppler-utils tesseract-ocr tesseract-ocr-eng ffmpeg \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The image's /data is owned by the unprivileged node user (uid 1000), so a named
# volume mounted there starts out writable. Bind mounts need `chown 1000:1000`.
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080 8081
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# Node runs as PID 1 and handles SIGTERM itself (src/server.ts drains requests, then closes the database).
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server.js"]
