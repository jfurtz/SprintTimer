# Sprint Time Tracker - multi-user server. Build from the repository root:  docker build -f server/Dockerfile -t sprint-time-tracker .
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY server/package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server/src ./src
COPY index.html ./public/index.html
RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- http://127.0.0.1:8787/healthz || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
