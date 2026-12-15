FROM node:22-slim AS build
WORKDIR /app
RUN npm install -g pnpm@10
COPY package.json pnpm-lock.yaml ./
RUN ONNXRUNTIME_NODE_INSTALL=skip pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080
RUN apt-get update && apt-get install -y --no-install-recommends \
    tesseract-ocr \
    tesseract-ocr-deu \
    tesseract-ocr-fra \
    tesseract-ocr-spa \
    tesseract-ocr-ita \
    poppler-utils \
    && rm -rf /var/lib/apt/lists/*
# OCR models (PP-OCR, Apache-2.0): pinned URLs, sha256-verified at build time; the build fails if a download or check fails.
COPY scripts/fetch-ocr-models.mjs ./scripts/fetch-ocr-models.mjs
COPY src/ocr/models.manifest.json ./src/ocr/models.manifest.json
RUN node scripts/fetch-ocr-models.mjs
RUN npm install -g pnpm@10
COPY package.json pnpm-lock.yaml ./
RUN ONNXRUNTIME_NODE_INSTALL=skip pnpm install --frozen-lockfile --prod && npm uninstall -g pnpm
COPY --from=build /app/dist ./dist
COPY main.ts server.ts tsconfig.json ./
COPY src ./src
COPY fonts ./fonts
EXPOSE 8080
USER node
CMD ["node_modules/.bin/tsx", "main.ts"]
