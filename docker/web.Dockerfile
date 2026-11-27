# DAMP web app: the signer compiled to WebAssembly, the Vite app, nginx.
# Build context: the folder holding damp/, wharfedale/, wharfedale-sdk-rs/ and malachite/ (path
# dependencies of the workspace's tests, which Cargo resolves even for the wasm build):
#   docker build -f damp/docker/web.Dockerfile -t damp-web:dev .
# `--target wasm-pkg --output type=local,dest=…` exports just the WebAssembly package (for `pnpm dev`).

FROM rust:1-bookworm AS wasm
# Debian's clang targets WebAssembly (secp256k1-zkp and the Simplicity C library are compiled for it).
RUN apt-get update && apt-get install -y --no-install-recommends clang llvm \
 && rm -rf /var/lib/apt/lists/* \
 && rustup target add wasm32-unknown-unknown
# Same version as the `wasm-bindgen` crate in damp/Cargo.lock.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    cargo install wasm-bindgen-cli --version 0.2.126 --locked
WORKDIR /src
COPY malachite /src/malachite
COPY wharfedale /src/wharfedale
COPY wharfedale-sdk-rs /src/wharfedale-sdk-rs
COPY damp/Cargo.toml damp/Cargo.lock /src/damp/
COPY damp/crates /src/damp/crates
WORKDIR /src/damp
ENV CC_wasm32_unknown_unknown=clang AR_wasm32_unknown_unknown=llvm-ar
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/damp/target \
    cargo build --release --locked --target wasm32-unknown-unknown -p simplicity-damp-signer --lib \
 && wasm-bindgen --target web --out-dir /pkg target/wasm32-unknown-unknown/release/simplicity_damp_signer.wasm

FROM scratch AS wasm-pkg
COPY --from=wasm /pkg /

FROM node:22-bookworm AS web
RUN corepack enable && corepack prepare pnpm@10.17.1 --activate
WORKDIR /app
COPY damp/package.json damp/pnpm-lock.yaml damp/pnpm-workspace.yaml ./
COPY damp/apps/web/package.json ./apps/web/
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY damp/apps/web ./apps/web
# Schemas and fixtures the app's typecheck includes.
COPY damp/registry ./registry
COPY damp/fixtures ./fixtures
COPY --from=wasm /pkg ./apps/web/src/generated/damp-signer
RUN pnpm --dir apps/web build

FROM nginx:1.27-alpine
COPY --from=web /app/apps/web/dist /usr/share/nginx/html
# Rendered by the image's entrypoint (envsubst) with NODE_UPSTREAM, FAUCET_UPSTREAM and
# REGISTRY_UPSTREAM.
COPY damp/docker/nginx.conf.template /etc/nginx/templates/default.conf.template
# Writes /usr/share/nginx/html/config.json from the node before nginx starts.
COPY --chmod=0755 damp/docker/damp-config.sh /docker-entrypoint.d/40-damp-config.sh
ENV NODE_UPSTREAM=http://rpc0:18443 FAUCET_UPSTREAM=http://web:8080 REGISTRY_UPSTREAM=http://damp-registry:8780 EXPLORER_URL=http://localhost:8080 WALLET_URL=http://localhost:8080
EXPOSE 80
