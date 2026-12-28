# syntax=docker/dockerfile:1
FROM debian:bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential cmake git ca-certificates libsqlite3-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN cmake -S . -B build -DCMAKE_BUILD_TYPE=Release \
    && cmake --build build -j"$(nproc)" \
    && ./build/leverink_tests

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libsqlite3-0 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --home /var/lib/leverink --create-home leverink
COPY --from=build /src/build/leverinkd /usr/local/bin/leverinkd
COPY web /usr/share/leverink/web
ENV LEVERINK_WEB_ROOT=/usr/share/leverink/web
USER leverink
WORKDIR /var/lib/leverink
EXPOSE 8080
# Mount your config at /etc/leverink/leverink.json (with "host": "0.0.0.0")
# and pass LEVERINK_INGEST_KEY in the environment.
ENTRYPOINT ["leverinkd", "--config", "/etc/leverink/leverink.json"]
