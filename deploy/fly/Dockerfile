# Same host as the root Dockerfile, but runs as root: Fly mounts volumes owned by root, and the
# Machine is its own VM.
# Bun pinned by digest and dependencies by bun.lock, so the same commit builds the same host.
# Raise it together with .github/workflows/verify.yml.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
ENV PORT=8080 \
    BLOBGRES_DATA_DIR=/data
EXPOSE 8080
CMD ["bun", "src/node/main.ts", "host"]
