# Stage 1 builds the web app. Stage 2 runs the server, which has no third-party packages.
FROM node:22-slim AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# Demo mode is opt-in. Run with -e EDUCRM_DEMO=1 for the demo (sample accounts and data), or with
# -e EDUCRM_MANAGER_EMAIL=you@office.example for a real office: the first start prints one manager sign-in and one device code.
FROM node:22-slim
ENV NODE_ENV=production PORT=8080 EDUCRM_DATA_DIR=/data
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY --from=web /app/web/dist ./web/dist
RUN mkdir -p /data && chown -R node:node /data
USER node
VOLUME /data
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.ts"]
