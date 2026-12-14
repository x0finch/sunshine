# Built from the repository root: docker build -f apps/web/Dockerfile .
FROM node:26.14.0-slim AS build
RUN npm install -g pnpm@10.32.1
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/signer/package.json apps/signer/
COPY apps/web/package.json apps/web/
COPY packages/ui/package.json packages/ui/
RUN pnpm install --frozen-lockfile --filter @sunshine/web...
COPY tsconfig.base.json vite.config.ts ./
COPY packages/ui packages/ui
COPY contracts/templates contracts/templates
COPY contracts/schemas contracts/schemas
COPY contracts/strategy_lifecycle.json contracts/
COPY contracts/approval_states.json contracts/
COPY contracts/receipt_statuses.json contracts/
COPY contracts/signer_states.json contracts/
# The console bundles the signing machine's contract checks and item-store schema.
COPY apps/signer/src apps/signer/src
COPY apps/web apps/web
RUN pnpm --filter @sunshine/web build

FROM node:26.14.0-slim
RUN npm install -g pnpm@10.32.1
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/signer/package.json apps/signer/
COPY apps/web/package.json apps/web/
COPY packages/ui/package.json packages/ui/
RUN pnpm install --frozen-lockfile --prod --filter @sunshine/web
COPY --from=build /repo/apps/web/dist apps/web/dist
COPY apps/web/drizzle apps/web/drizzle
COPY apps/web/src/lib/server apps/web/src/lib/server
# The signing machine's contract checks are bundled into the server; their JSON schemas are
# read at runtime.
COPY contracts/schemas contracts/schemas
ENV CONTRACTS_DIR=/repo/contracts
WORKDIR /repo/apps/web
USER node
ENV PORT=3000
EXPOSE 3000
CMD ["node_modules/.bin/srvx", "serve", "--prod", "--entry", "dist/server/server.js", "--static", "../client"]
