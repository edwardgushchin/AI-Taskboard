FROM node:24.14.0-bookworm
WORKDIR /opt/check
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    python3 --version && git --version && npm ci --include=dev --ignore-scripts --no-audit --no-fund --maxsockets=6
COPY scripts/headless.mjs ./
