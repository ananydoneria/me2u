# The relay. Mount a volume at /data. ME2U_RELAY_KEY keeps it to people with your links; see README.md.
# If the host mounts volumes as root (Railway does), also set RAILWAY_RUN_UID=0 or its equivalent.
FROM node:24-alpine
WORKDIR /app
COPY package.json cli.js ./
COPY server ./server
COPY plugin/src/crypto.js ./plugin/src/crypto.js
RUN mkdir /data && chown node /data
USER node
ENV HOST=0.0.0.0 PORT=8787 ME2U_RELAY_DB=/data/relay.db
EXPOSE 8787
CMD ["node", "cli.js", "relay"]
