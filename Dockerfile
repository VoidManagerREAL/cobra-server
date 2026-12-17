# Cobra Remote: the phone dashboard (web/remote) and the relay (server/remote-relay) on one address.
# one address. Build from the repository's root:
#   docker build -f server/Dockerfile -t voidmanager-server .
#   docker run -p 8788:8788 voidmanager-server
# Put it behind HTTPS (your host does this: Render, Railway, Fly, a VPS with Caddy). It listens on
# $PORT when the host sets one, else 8788.

FROM node:22-alpine AS page
WORKDIR /web
COPY web/remote/package.json web/remote/package-lock.json ./
RUN npm ci
COPY web/remote/ ./
# The page shares type files with the desktop app; they resolve to /src/bindings from here.
COPY src/bindings /src/bindings
RUN npm run build

FROM rust:1-alpine AS relay
RUN apk add --no-cache musl-dev
WORKDIR /app
COPY server/remote-relay/Cargo.toml server/remote-relay/Cargo.lock ./
COPY server/remote-relay/src ./src
RUN cargo build --release --locked

FROM scratch
COPY --from=relay /app/target/release/voidmanager-remote-relay /voidmanager-server
COPY --from=page /web/dist /dashboard
USER 10001:10001
ENV VOIDMANAGER_DASHBOARD_DIR=/dashboard
EXPOSE 8788
ENTRYPOINT ["/voidmanager-server"]
