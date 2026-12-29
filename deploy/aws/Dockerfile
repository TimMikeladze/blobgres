# Host image: one tenant per Lambda MicroVM (or many tenants per Fargate task / EC2 instance).
# Build from the repo root:  docker build -f deploy/aws/Dockerfile -t blobgres-host .
# Bun pinned by digest and dependencies by bun.lock, so the same commit builds the same host.
# Raise it together with .github/workflows/verify.yml.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18
WORKDIR /app
COPY package.json bun.lock ./
# --ignore-scripts: the Workers WASM build (prepare) is not needed; the host runs stock PGlite.
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
ENV PORT=8080 \
    BLOBGRES_MICROVM=1 \
    BLOBGRES_JOURNAL=append
EXPOSE 8080
CMD ["bun", "src/node/main.ts", "host"]
