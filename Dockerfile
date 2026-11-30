FROM node:26.13.1-trixie-slim AS deps
WORKDIR /app
COPY vendor/ vendor/
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && find node_modules -type d \( -name tests -o -name test \) -prune -exec rm -rf {} +

FROM node:26.13.1-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends restic ca-certificates && rm -rf /var/lib/apt/lists/* && install -d -m 0700 -o node -g node /data /keys
WORKDIR /app
COPY --from=deps /app/node_modules node_modules/
COPY package.json ./
COPY src/ src/
COPY public/ public/
COPY modules/ modules/
RUN chmod 755 src/cli.ts && ln -s /app/src/cli.ts /usr/local/bin/pm
ENV PM_DATA_DIR=/data PM_MASTER_KEY_FILE=/keys/master.key PM_HOST=0.0.0.0 PM_PORT=3000 NODE_ENV=production PM_BIBLE_DATA_DIR=/bible HOME=/tmp RESTIC_CACHE_DIR=/tmp/restic-cache
USER 1000:1000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.PM_PORT+'/healthz').then(async r=>process.exit(r.ok && (await r.json()).ok ? 0 : 1)).catch(()=>process.exit(1))"]
CMD ["node","src/server.ts"]
