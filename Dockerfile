# Bun host: serves any number of tenants over the same HTTP API as the Worker.
#   docker build -t blobgres .
#   docker run -p 8080:8080 -e BLOBGRES_TOKEN=dev-token -v blobgres-data:/data blobgres
# Runs stock PGlite from npm, so the Workers WASM build (build:wasm) is not needed.
# For one tenant per Lambda MicroVM use deploy/aws/Dockerfile instead.
# Bun pinned by digest and dependencies by bun.lock, so the same commit builds the same host.
# Raise it together with .github/workflows/verify.yml.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN mkdir -p /data && chown bun:bun /data
USER bun
ENV PORT=8080 \
    BLOBGRES_DATA_DIR=/data
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
  CMD bun -e "fetch('http://127.0.0.1:' + (process.env.PORT ?? 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
# `docker stop` ends requests, streams and connections in order and ships changes (up to 8s).
CMD ["bun", "src/node/main.ts", "host"]
