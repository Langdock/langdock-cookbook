FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    fonts-liberation \
    fonts-noto-core \
    fonts-noto-color-emoji \
    fonts-dejavu-core \
    fonts-freefont-ttf \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.17.0 --activate
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm run build && test -s dist/mcp-app.html && test -s dist/block-compiler.iife.js
ENV NODE_ENV=production PORT=8080 CHROMIUM_PATH=/usr/bin/chromium
RUN test -x "$CHROMIUM_PATH"
EXPOSE 8080
CMD ["./node_modules/.bin/tsx", "main.ts"]
