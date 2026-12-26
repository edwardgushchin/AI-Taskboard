FROM node:24.14.0-bookworm
WORKDIR /opt/eslint
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    python3 --version && npm ci --ignore-scripts --no-audit --no-fund --maxsockets=6
COPY eslint.config.mjs ./
