# LEVERINK — ecosystem backend (C++20)

`leverinkd` is the server behind LEVERINK's premium features:

| Feature | What it does |
|---|---|
| **Leaderboard** | Weekly / monthly / all-time rankings by realized PnL, volume, ROI, trades or win rate, with filters and pagination |
| **Watchlist** | Per-account favourite markets and recently viewed markets, with live price, 24h change, funding and volume |
| **Public trader profiles** | Shareable `/trader/0x…` profiles with verified stats, history, most-traded markets and badges; opt-out supported |
| **Referral program** | Codes, links, referred users, referred volume and fees; rebate architecture in place but **inactive** |
| **Risk management** | Liquidation, position-size, margin and PnL calculators; risk alerts; stop-loss / take-profit configuration |

It is a JSON REST API. The web client (Trade, Markets, Portfolio, Leaderboard,
Watchlist, Rewards, Docs) talks to it; see [docs/API.md](docs/API.md).

## Web client

`web/` holds the site (plain HTML, CSS and JavaScript, no build step): Trade,
Markets, Portfolio, Leaderboard, Watchlist, Rewards, Docs and trader profiles.
Set `server.web_root` in the config (or `LEVERINK_WEB_ROOT`) and `leverinkd`
serves it on the same address as the API; leave it empty for API-only. The
client shows only what the API returns: with no venue data it shows empty
states, never sample data.

**Live market data.** Prices, funding, volume, candles, order books and recent
trades for the top 100 perpetual markets, and the connected wallet's trading
account (balances, positions, orders, fills), are read by the browser straight
from a public market-data feed (Hyperliquid's public API; see `FEED` at the top of `web/app.js` and
`server.market_data_origins` in the config). It is read-only reference data:
no orders are sent anywhere, and order entry stays disabled until LEVERINK is
integrated with an exchange. Charts use TradingView Lightweight Charts
(Apache-2.0, bundled in `web/vendor/`).

**Trading.** The Trade page places real orders on the Hyperliquid exchange
through `web/vendor/trading.js` (source and rebuild steps in `web-src/`). The
user approves a browser-held trading key once ("Enable trading"); that key can
place and cancel orders and set leverage, but cannot withdraw. Supported:
market and limit orders, leverage, reduce-only, take-profit / stop-loss,
cancel, close position, withdrawal to the owner's own wallet, and an in-site USDC deposit (a plain transfer to the exchange bridge, which its docs mark as legacy: re-check before launch). Every order passes a
confirmation dialog. The signing output was cross-checked offline against the
official Python SDK; it has not been exercised against the live exchange here.

**Stateless sign-in.** With `LEVERINK_SESSION_SECRET` (or
`LEVERINK_SESSION_SECRET_FILE`) set, sign-in challenges and session tokens are
signed instead of stored, so sessions survive restarts and work across several
instances. Without it, sessions are rows in the database.

## Data integrity rules (enforced in code)

- **No fabricated data.** Trading data enters only through the authenticated
  ingest API, pushed by your venue indexer. There is no seed data, no demo
  mode and no simulated activity. With nothing indexed, the leaderboard is empty.
- **Incomplete data is labelled.** Every response built from trading data
  carries a `data_status` block (`complete`, per-source sync cursor).
- **ROI is never estimated.** It is reported only when the venue supplied
  margin for every closed trade; otherwise it is `null` with a `roi_status`.
- **Verified vs self-reported.** Profile responses keep `verified` (from
  fills) and `self_reported` (username, avatar) in separate objects.
- **No invented rewards.** The only rebate policy that ships is
  `InactiveRebatePolicy`: rebates and earnings are `null`, status `not_active`.
- **No promised protection.** With no execution backend, SL/TP triggers are
  stored as `not_armed` and every response carries an explicit warning.
- **Estimates are labelled.** Calculator output has `is_estimate: true`, the
  model id, its assumptions, and the exact spec values and source used.
- **No floating-point money.** All values use an overflow-checked fixed-point
  `Decimal` (8 decimal places); JSON floats are rejected at the API boundary.

## Build

Requirements: a C++20 compiler (GCC 11+ / Clang 14+), CMake 3.20+, SQLite3
development headers, git. Other dependencies (nlohmann/json, cpp-httplib,
libsecp256k1, doctest) are fetched by CMake at pinned versions.

```bash
# Debian / Ubuntu
sudo apt-get install -y build-essential cmake git libsqlite3-dev

cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j
ctest --test-dir build --output-on-failure
```

## Run

```bash
cp config/leverink.example.json config/leverink.json
# 1. Replace every market spec with the venue's published numbers and set spec_source.
# 2. Set server.public_base_url, auth.domain and cors_allowed_origins.

export LEVERINK_INGEST_KEY="$(openssl rand -hex 32)"   # shared with the indexer
./build/leverinkd --config config/leverink.json
```

The server **refuses to start** while any `spec_source` still begins with
`EXAMPLE`. For local development only, pass `--allow-example-specs`.

Docker:

```bash
docker build -t leverinkd .
docker run -p 8080:8080 -e LEVERINK_INGEST_KEY=... \
  -v $PWD/config/leverink.json:/etc/leverink/leverink.json:ro \
  -v leverink-data:/var/lib/leverink leverinkd
```

## What you must connect before launch

This repository is complete and tested, but three things depend on your
trading venue and cannot be written without it:

1. **Venue indexer** — a process that reads fills, positions and tickers from
   the venue (API or chain events) and pushes them to `/internal/v1/*`.
   The payload formats are in [docs/API.md](docs/API.md#internal-ingest-api).
2. **Real contract specs** — max leverage, maintenance margin, fee rates per
   market in the config. If the venue uses tiered maintenance margin or a
   different liquidation rule, adapt `src/risk/calculators.cpp` (one function).
3. **Execution backend for SL/TP** — implement `TriggerExecutor`
   (`include/leverink/services/risk_service.hpp`) against the venue's native
   trigger orders or a keeper, and pass it in `src/main.cpp`. Until then
   triggers are saved but not armed, and the API says so.

Fee rebates likewise stay off until a real fee-sharing mechanism exists:
implement `RebatePolicy` and write accruals to the `rebate_accruals` ledger.

## Layout

```
include/leverink/
  core/        Decimal, ApiError, Clock, address + symbol validation
  crypto/      Keccak-256, personal_sign recovery, CSPRNG helpers
  storage/     SQLite RAII wrapper, migrations
  risk/        Pure calculators (no I/O)
  services/    auth, ingest, market, leaderboard, profile, watchlist, referral, risk
  http/        REST API server
src/           Implementations, mirroring include/
tests/         Unit tests (doctest): decimal, crypto, calculators, services
config/        Example configuration
docs/          API reference
```

Each service owns one feature, takes its dependencies through its constructor
and has no global state, so services are reusable and testable in isolation
(the tests wire them to an in-memory database and a fake clock).

## Security notes

- **Sign-in** is wallet-signature based (EIP-191 `personal_sign`): single-use,
  expiring challenges; only a hash of the session token is stored. No passwords
  or private keys ever reach the server. Contract wallets (EIP-1271) are not
  supported yet.
- **SQL** is fully parameterised; sort orders come from enums, never from input.
- **Ingest API** is authenticated with a shared secret compared in constant
  time. Keep `/internal/*` off the public internet as well.
- **TLS** is not terminated here. Run behind a reverse proxy (Caddy, nginx, a
  cloud load balancer) that provides HTTPS. Note that rate limiting keys on the
  peer address, so behind a proxy add edge rate limiting too.
- Rate limits, request-size limits and CORS allow-listing are built in.

## Scaling notes

SQLite in WAL mode with one shared connection is deliberate: simple to run and
enough for a single instance. Requests are serialised on the connection. To
scale out, replace `storage/database.*` with a PostgreSQL-backed
implementation — services only use `prepare/bind/step`. Aggregate sums are
64-bit fixed-point: one trader's summed volume is capped at about 92 billion
quote units per query, and SQLite raises an error rather than wrapping.

This is a long-running server: deploy it on a VM or container host. It cannot
run on serverless static/edge platforms such as Vercel; host the web client
there and point it at this API.
