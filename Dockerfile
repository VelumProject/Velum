# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Reproducible image: base pinned by digest (scripts/pin-images.mjs), lockfile-exact deps, no install scripts,
# fixed timestamps. Build with:
#   docker buildx build --build-arg SOURCE_DATE_EPOCH=$(git log -1 --format=%ct) --build-arg BUILD_SHA=$(git rev-parse HEAD) \
#     --output type=image,name=<ref>,rewrite-timestamp=true .
# Two builds of the same commit must produce the same digest (checked in CI, .github/workflows/release.yml).
ARG NODE_IMAGE=node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5

FROM ${NODE_IMAGE} AS build
ARG SOURCE_DATE_EPOCH=0
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    CI=true \
    PNPM_HOME=/pnpm \
    npm_config_update_notifier=false
WORKDIR /app
RUN npm install --global --no-audit --no-fund pnpm@12.23.0
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY apps ./apps
COPY packages ./packages
COPY contracts/package.json ./contracts/package.json
COPY scripts ./scripts
COPY tsconfig.base.json turbo.json ./
# --ignore-scripts: no dependency can run code (or inject entropy) at install time
RUN pnpm install --frozen-lockfile --ignore-scripts \
 && find /app -exec touch -h -d "@${SOURCE_DATE_EPOCH}" {} +

FROM ${NODE_IMAGE}
ARG BUILD_SHA=dev
LABEL org.opencontainers.image.revision=${BUILD_SHA} \
      org.opencontainers.image.source="this repository"
ENV NODE_ENV=production \
    BUILD_SHA=${BUILD_SHA}
WORKDIR /app
COPY --from=build --chown=node:node /app /app
COPY --from=build /usr/local/lib/node_modules/pnpm /usr/local/lib/node_modules/pnpm
RUN ln -sf /usr/local/lib/node_modules/pnpm/bin/pnpm.cjs /usr/local/bin/pnpm
USER node
