# Stage 1 builds the web app. Stage 2 turns the server into plain JavaScript and compresses the web app, once, so the
# running container never does either. Stage 3 is what runs; the server has no third-party packages.
FROM node:22-slim AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:22-slim AS build
WORKDIR /app
COPY package.json ./
COPY scripts ./scripts
COPY server ./server
COPY --from=web /app/web/dist ./web/dist
RUN node --disable-warning=ExperimentalWarning scripts/build.mjs /app/out

# Demo mode is opt-in. Run with -e EDUCRM_DEMO=1 for the demo (sample accounts and data), or with
# -e EDUCRM_MANAGER_EMAIL=you@office.example for a real office: the first start prints one manager sign-in and one device code.
FROM node:22-slim
ENV NODE_ENV=production PORT=8080 EDUCRM_DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/out ./
# The finished image must start and answer before it can replace the one that is live. If this fails, the build fails
# and the host keeps the version it has.
COPY scripts/check.mjs /tmp/check.mjs
RUN node /tmp/check.mjs /app && rm /tmp/check.mjs
RUN mkdir -p /data && chown -R node:node /data
USER node
VOLUME /data
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
