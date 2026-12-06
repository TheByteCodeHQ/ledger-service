FROM node:24-alpine

ENV NODE_ENV=production \
    PORT=8080 \
    LEDGER_DB=/data/ledger.db \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning

WORKDIR /app
# No dependencies to install: the service uses only Node's standard library.
COPY package.json ./
COPY src ./src

# The ledger lives on a volume so it survives container replacement; the process runs as an unprivileged user.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
