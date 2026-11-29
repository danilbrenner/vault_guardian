FROM --platform=$BUILDPLATFORM golang:1.27.3-bookworm AS build

ARG TARGETOS
ARG TARGETARCH

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w" -o /out/bw-mcp ./cmd/bw-mcp

FROM node:22.18-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && npm install --global @bitwarden/cli \
    && rm -rf /var/lib/apt/lists/ /root/.npm

WORKDIR /app
COPY --from=build --chown=node:node /out/bw-mcp /usr/local/bin/bw-mcp
RUN install -d -o node -g node /var/lib/bw

ENV BW_DATA_DIR=/var/lib/bw
ENV BW_SECRETS_DIR=/run/secrets

USER node
ENTRYPOINT ["/usr/local/bin/bw-mcp"]
