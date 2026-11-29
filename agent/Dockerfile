FROM node:22.18-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN install -d -o node -g node /var/lib/vault-guardian

ENV IMPORTANT_PATH=/var/lib/vault-guardian/important.csv

USER node
CMD ["npm", "start"]
