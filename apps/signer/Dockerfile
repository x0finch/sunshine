# Built from the repository root: docker build -f apps/signer/Dockerfile .
FROM node:26.14.0-slim
RUN npm install -g pnpm@10.32.1
WORKDIR /repo
# Every workspace manifest, so the lockfile matches; only the signer's dependencies install.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/signer/package.json apps/signer/
COPY apps/web/package.json apps/web/
COPY packages/ui/package.json packages/ui/
RUN pnpm install --frozen-lockfile --prod --filter @sunshine/signer
COPY contracts contracts
COPY apps/signer apps/signer
WORKDIR /repo/apps/signer
# The state and vault live on a volume the node user owns (fly.toml mounts it at /data).
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["node", "src/main.ts"]
