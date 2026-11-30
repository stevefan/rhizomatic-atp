FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY src ./src
COPY apps ./apps
COPY deploy/commons-mcp/tsconfig.build.json ./deploy/commons-mcp/tsconfig.build.json
RUN npx tsc -p deploy/commons-mcp/tsconfig.build.json

FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist

USER node

ENV MCP_HOST=0.0.0.0
ENV MCP_PORT=3100

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3100/health || exit 1

CMD ["node", "dist/apps/commons/mcp.js"]
