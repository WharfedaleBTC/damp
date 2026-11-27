# The DAMP registry service (crates/damp-registry): the one writer of the registry volume.
# Build context: the folder holding damp/, wharfedale/, wharfedale-sdk-rs/ and malachite/ (path
# dependencies of the workspace's tests, which Cargo resolves even for this binary):
#   docker build -f damp/docker/registry.Dockerfile -t damp-registry:dev .

FROM rust:1-bookworm AS build
WORKDIR /src
COPY malachite /src/malachite
COPY wharfedale /src/wharfedale
COPY wharfedale-sdk-rs /src/wharfedale-sdk-rs
COPY damp/Cargo.toml damp/Cargo.lock /src/damp/
COPY damp/crates /src/damp/crates
WORKDIR /src/damp
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/damp/target-registry \
    cargo build --release --locked -p damp-registry --target-dir target-registry \
 && cp target-registry/release/damp-registry /usr/local/bin/

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/damp-registry /usr/local/bin/damp-registry
ENV DAMP_REGISTRY_DIR=/registry DAMP_REGISTRY_ESPLORA=http://rpc0:18443 DAMP_REGISTRY_LISTEN=0.0.0.0:8780
EXPOSE 8780
CMD ["damp-registry"]
