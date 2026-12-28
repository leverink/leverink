# LEVERINK API reference

Base URL: wherever `leverinkd` is served (e.g. `https://api.leverink.xyz`).

## Conventions

- All bodies are JSON. Errors are `{"error": {"code": "...", "message": "..."}}`.
- **Decimals are strings** (`"67000.5"`), at most 8 decimal places. Whole
  numbers may be sent as JSON integers. JSON floats are rejected.
- Timestamps are Unix milliseconds, UTC.
- Authenticated endpoints need `Authorization: Bearer <token>`.
- Paginated endpoints take `page` (from 1) and `page_size` (1–100, default 25)
  and return `total` and `total_pages`.
- `data_status` accompanies everything derived from trading data:

```json
{ "verified": true, "complete": false,
  "sources": [{ "source": "venue-indexer", "synced_through": 1798430000000, "backfill_complete": false }],
  "note": "Historical backfill is still in progress; statistics are incomplete." }
```

Show an "incomplete data" label whenever `complete` is `false`.

## Navigation mapping

| App area | Endpoints |
|---|---|
| Markets / Watchlist | `GET /v1/markets`, `/v1/watchlist*` |
| Leaderboard | `GET /v1/leaderboard` |
| Trader profile (leaderboard row, wallet menu) | `GET /v1/traders/{address}`, `/v1/me/profile` |
| Rewards → Referrals | `/v1/referrals/*` |
| Trade + Portfolio → Risk | `/v1/risk/*` |

---

## Sign-in

| Method | Path | Auth | |
|---|---|---|---|
| POST | `/v1/auth/challenge` | – | Body `{"address"}` → `{"message", "expires_at"}` |
| POST | `/v1/auth/verify` | – | Body `{"address", "signature"}` → `{"token", "address", "expires_at"}` |
| POST | `/v1/auth/logout` | user | Revokes the session |

When the server runs in stateless mode the challenge also returns a `ticket`;
send it back to `/v1/auth/verify` together with the `message`
(`{"address", "signature", "message", "ticket"}`).

Flow: request a challenge, have the wallet sign `message` verbatim with
`personal_sign`, post the signature. Works with any EVM wallet that supports
`personal_sign` (MetaMask, Rabby, WalletConnect wallets, Coinbase Wallet, …).
Challenges are single-use and expire.

## Markets

| Method | Path | Auth | |
|---|---|---|---|
| GET | `/v1/markets` | – | All supported markets with tickers |
| GET | `/v1/markets/{symbol}` | – | One market |

`ticker` is `null` until the indexer reports a price. `ticker.stale` is `true`
when the last update is older than `risk.ticker_stale_after_seconds`; show a
stale price as stale, not as live. For live updates, poll this endpoint.

## Leaderboard

`GET /v1/leaderboard`

| Query | Values | Default |
|---|---|---|
| `period` | `weekly` (since Monday 00:00 UTC), `monthly` (since the 1st), `all` | `weekly` |
| `sort` | `pnl`, `volume`, `roi`, `trades`, `win_rate` | `pnl` |
| `market` | a supported symbol | all markets |
| `min_trades` | integer ≥ 1 | 1 |
| `page`, `page_size` | | 1, 25 |

Each row: `rank`, `address`, `profile_path`, `hidden`, `identity`
(`username`, `avatar_url`, `self_reported: true`) and `stats`:

| Field | Meaning |
|---|---|
| `realized_pnl` | Sum of venue-reported realized PnL, before fees |
| `fees_paid`, `net_pnl` | Fees, and realized PnL minus fees |
| `volume` | Sum of fill notionals |
| `trades` | Number of fills |
| `closed_trades`, `winning_trades` | Fills that closed size, and those with PnL > 0 |
| `win_rate_pct` | `winning / closed`; `null` with no closed trades |
| `roi_pct` | Realized PnL / margin on closed trades; `null` unless margin is known for all of them |
| `roi_status` | `complete`, `incomplete_margin_data` or `no_closed_trades` |

Traders who opted out of public visibility keep their rank and stats, but
`address`, `identity` and `profile_path` are `null` and `hidden` is `true`.
`sort=roi` and `sort=win_rate` include only traders for whom the metric is
defined; the response `notes` explain this.

## Trader profiles

| Method | Path | Auth | |
|---|---|---|---|
| GET | `/v1/traders/{address}` | optional | Public profile |
| GET | `/v1/traders/{address}/trades` | optional | Paginated trade history |
| GET | `/v1/me/profile` | user | Own profile |
| PATCH | `/v1/me/profile` | user | Update own profile |

`PATCH` body, any of: `username` (3–20 chars `[A-Za-z0-9_]`, unique, or
`null`), `avatar_url` (`https://…`, or `null`), `is_public` (boolean).

Profile shape:

```json
{ "address": "0x…", "profile_url": "https://leverink.xyz/trader/0x…", "is_public": true,
  "self_reported": { "username": "…", "avatar_url": "…", "note": "…" },
  "verified": { "stats": { }, "favorite_markets": [ ], "achievements": [ ],
                "first_trade_at": 0, "last_trade_at": 0, "data_status": { } } }
```

A hidden profile returns `404` to everyone but its owner. `favorite_markets`
is the verified most-traded list, not the private watchlist. Share a profile
with `profile_url`.

## Watchlist

All require sign-in and return `{"favorites": [...], "recently_viewed": [...]}`.

| Method | Path | |
|---|---|---|
| GET | `/v1/watchlist` | Current lists with tickers |
| PUT | `/v1/watchlist/{symbol}` | Add a favourite (idempotent) |
| DELETE | `/v1/watchlist/{symbol}` | Remove a favourite |
| POST | `/v1/watchlist/recent/{symbol}` | Record a market view (keeps the latest 12) |

Each entry includes `trade_path` for one-click access to the terminal.
**Local fallback:** signed-out clients keep the same lists in local storage and
replay them with `PUT` after sign-in.

## Referrals

| Method | Path | Auth | |
|---|---|---|---|
| GET | `/v1/referrals/me` | user | Code, link and totals (creates the code on first call) |
| POST | `/v1/referrals/bind` | user | Body `{"code"}`: set the caller's referrer (once) |
| GET | `/v1/referrals/history` | user | Paginated referees with volume and fees |

```json
{ "code": "Z5RCX36A", "link": "https://leverink.xyz/?ref=Z5RCX36A",
  "referred_users": 0, "referral_volume": "0", "referral_fees_paid": "0", "referral_trades": 0,
  "rebates": { "status": "not_active", "eligible_fee_rebates": null,
               "earnings": null, "payable": null, "note": "…" } }
```

While `rebates.status` is `not_active`, show the note, not an amount: `null`
means "not applicable", not zero. Only fills executed after binding count.

## Risk

### Calculators (public, stateless)

All take `"market"` and return an envelope:

```json
{ "is_estimate": true, "model": "isolated_linear_v1", "market": "BTC-PERP",
  "result": { }, "spec_used": { "source": "…" }, "assumptions": ["…"] }
```

| Path | Body | Result |
|---|---|---|
| `POST /v1/risk/calc/liquidation` | `direction`, `entry_price`, `size`, and one of `leverage` / `margin` | `estimated_liquidation_price` (`null` if none), `margin`, `leverage`, `notional`, `distance_from_entry_pct` |
| `POST /v1/risk/calc/position-size` | `equity`, `risk_pct`, `entry_price`, `stop_price` | `suggested_size`, `risk_amount`, `stop_distance`, `notional`, `required_leverage`, `exceeds_max_leverage` |
| `POST /v1/risk/calc/margin` | `entry_price`, `size`, `leverage`, `equity` | `initial_margin`, `maintenance_margin`, `available_margin`, `margin_utilization_pct` |
| `POST /v1/risk/calc/pnl` | `direction`, `entry_price`, `exit_price`, `size`, `leverage`, optional `entry_is_maker`, `exit_is_maker` | `gross_pnl`, `entry_fee`, `exit_fee`, `total_fees`, `estimated_net_pnl`, `return_on_margin_pct` |

Always render `is_estimate` results as estimates and surface `assumptions`.

### Alerts

`GET /v1/risk/alerts` (user) evaluates the caller's indexed positions against
live mark prices. Alert `type`s: `approaching_liquidation`,
`high_margin_utilization`, `significant_unrealized_loss`, `position_exposure`.
Positions without a fresh mark price are listed under `unevaluated` rather
than guessed. Alerts are informational only.

### Stop-loss / take-profit

| Method | Path | |
|---|---|---|
| GET | `/v1/risk/triggers` | List active triggers |
| POST | `/v1/risk/triggers` | Body: `market`, `kind` (`stop_loss`/`take_profit`), `direction`, `trigger_price`, optional `size` (omit = whole position) |
| PATCH | `/v1/risk/triggers/{id}` | Body: `trigger_price` and/or `size` (`null` = whole position) |
| DELETE | `/v1/risk/triggers/{id}` | Cancel |

Every response includes `execution`. When `execution.supported` is `false`,
triggers have status `not_armed` and **are not executed**; display
`execution.warning` next to them. Statuses: `not_armed`, `armed`, `triggered`,
`cancelled`, `failed`.

---

## Internal ingest API

For the venue indexer only. `Authorization: Bearer $LEVERINK_INGEST_KEY`.
Disabled when the key is not set. Up to 5,000 items per request.

**`POST /internal/v1/fills`** — idempotent on `venue_fill_id`; all-or-nothing.

```json
{ "source": "venue-indexer",
  "fills": [{ "venue_fill_id": "…", "trader": "0x…", "market": "BTC-PERP", "side": "sell",
              "price": "67500", "size": "0.1", "fee": "3.375", "realized_pnl": "49.95",
              "is_close": true, "margin_used": "670.005", "executed_at": 1798430000000 }] }
```

`realized_pnl` is the venue's figure before fees and must be `"0"` unless
`is_close` is true. `margin_used` is optional; without it ROI is not reported.

**`POST /internal/v1/tickers`**

```json
{ "source": "venue-indexer",
  "tickers": [{ "market": "BTC-PERP", "mark_price": "67480.25", "index_price": "67475",
                "change_24h_pct": "-1.25", "funding_rate": "0.0001", "volume_24h": "123456.5" }] }
```

**`POST /internal/v1/positions`** — replaces one trader's open-position snapshot.

```json
{ "source": "venue-indexer", "trader": "0x…",
  "account": { "equity": "1000", "margin_used": "670" },
  "positions": [{ "market": "BTC-PERP", "direction": "long", "size": "0.1",
                  "entry_price": "67000", "margin": "670", "liquidation_price": "60700" }] }
```

Send `liquidation_price` when the venue provides one; it takes precedence over
the model estimate.

**`POST /internal/v1/sync-state`**

```json
{ "source": "venue-indexer", "synced_through": 1798430000000, "backfill_complete": true }
```

Report `backfill_complete: true` only once all historical fills are loaded;
until then every statistic is labelled incomplete.
