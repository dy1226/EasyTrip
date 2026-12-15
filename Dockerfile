# syntax=docker/dockerfile:1
# ================================
# 阶段一：构建前端（Vue + Vite）
# ================================
FROM node:22-slim AS frontend-builder

WORKDIR /build

COPY frontend/package.json frontend/package-lock.json* ./
RUN npm install --registry=https://registry.npmmirror.com

COPY frontend/ ./

ARG VITE_AMAP_WEB_JS_KEY
ARG VITE_AMAP_SECURITY_JS_CODE
ENV VITE_API_BASE_URL=""
ENV VITE_AMAP_WEB_JS_KEY=${VITE_AMAP_WEB_JS_KEY:-}
ENV VITE_AMAP_SECURITY_JS_CODE=${VITE_AMAP_SECURITY_JS_CODE:-}

RUN npx vite build

# ================================
# 阶段二：后端（TypeScript + pi SDK）
# ================================
FROM node:22-slim

WORKDIR /app

# 高德 MCP 通过 uvx 拉起，因此保留 uv；python3 是 uvx 运行 MCP 服务器的运行时。
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl python3 \
    && rm -rf /var/lib/apt/lists/* \
    && curl -LsSf https://astral.sh/uv/install.sh | sh
ENV PATH="/root/.local/bin:${PATH}"

COPY server/package.json server/package-lock.json* ./server/
RUN cd server && npm install --registry=https://registry.npmmirror.com --omit=dev=false

COPY server/ ./server/
COPY --from=frontend-builder /build/dist ./frontend/dist

# 预下载 amap-mcp-server，避免首次请求时在线拉取超时
RUN uvx amap-mcp-server --help || true

WORKDIR /app/server

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=7860

EXPOSE 7860

CMD ["npx", "tsx", "src/main.ts"]
