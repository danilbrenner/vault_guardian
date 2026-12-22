FROM node:22.18-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && npm install --global @bitwarden/cli \
    && rm -rf /var/lib/apt/lists/ /root/.npm

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
RUN install -d -o node -g node /var/lib/bw /var/lib/important

USER node
ENTRYPOINT ["node", "src/index.ts"]
