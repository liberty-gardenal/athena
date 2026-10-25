FROM node:24-alpine
ENV NODE_ENV=production \
    PORT=8787 \
    DATABASE_PATH=/data/athena-sync.db
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY web ./web
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/health >/dev/null || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.js"]
