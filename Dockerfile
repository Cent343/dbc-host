FROM node:20-alpine
WORKDIR /app
COPY package.json relay.js bridge.js portfolio.js notify.js supa.js apiwap.js wa-send.js wa-reset.js brokers.js exness.js exness-trader.js ./
RUN mkdir -p /data
ENV PORT=8787 DATA_FILE=/data/relay-data.json
EXPOSE 8787
CMD ["node", "relay.js"]
