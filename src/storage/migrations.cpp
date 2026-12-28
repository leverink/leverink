#include "leverink/storage/database.hpp"

#include <vector>

namespace leverink {
namespace {

// Append only. Never edit a migration that has shipped.
// All monetary columns hold Decimal raw values (integer, scaled by 1e8).
// All timestamps are Unix milliseconds, UTC.
const std::vector<const char*>& migrations() {
  static const std::vector<const char*> list = {
      // 1 — verified trading data pushed by the venue indexer
      R"sql(
      CREATE TABLE fills (
        id            INTEGER PRIMARY KEY,
        venue_fill_id TEXT    NOT NULL UNIQUE,
        trader        TEXT    NOT NULL,
        market        TEXT    NOT NULL,
        side          TEXT    NOT NULL CHECK (side IN ('buy','sell')),
        price         INTEGER NOT NULL,
        size          INTEGER NOT NULL,
        notional      INTEGER NOT NULL,
        fee           INTEGER NOT NULL,
        realized_pnl  INTEGER NOT NULL,
        is_close      INTEGER NOT NULL CHECK (is_close IN (0,1)),
        margin_used   INTEGER,
        executed_at   INTEGER NOT NULL,
        source        TEXT    NOT NULL,
        ingested_at   INTEGER NOT NULL
      );
      CREATE INDEX fills_trader_time ON fills (trader, executed_at DESC);
      CREATE INDEX fills_time        ON fills (executed_at);

      CREATE TABLE sync_state (
        source            TEXT PRIMARY KEY,
        synced_through    INTEGER NOT NULL,
        backfill_complete INTEGER NOT NULL CHECK (backfill_complete IN (0,1)),
        updated_at        INTEGER NOT NULL
      );

      CREATE TABLE tickers (
        market         TEXT PRIMARY KEY,
        mark_price     INTEGER NOT NULL,
        index_price    INTEGER,
        change_24h_pct INTEGER,
        funding_rate   INTEGER,
        volume_24h     INTEGER,
        updated_at     INTEGER NOT NULL,
        source         TEXT    NOT NULL
      );

      CREATE TABLE positions (
        trader            TEXT    NOT NULL,
        market            TEXT    NOT NULL,
        direction         TEXT    NOT NULL CHECK (direction IN ('long','short')),
        size              INTEGER NOT NULL,
        entry_price       INTEGER NOT NULL,
        margin            INTEGER NOT NULL,
        liquidation_price INTEGER,
        updated_at        INTEGER NOT NULL,
        source            TEXT    NOT NULL,
        PRIMARY KEY (trader, market)
      );

      CREATE TABLE accounts (
        trader      TEXT PRIMARY KEY,
        equity      INTEGER NOT NULL,
        margin_used INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        source      TEXT    NOT NULL
      );
      )sql",

      // 2 — user accounts: wallet sessions and self-reported profile data
      R"sql(
      CREATE TABLE auth_challenges (
        address    TEXT PRIMARY KEY,
        message    TEXT    NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        address    TEXT    NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX sessions_address ON sessions (address);

      CREATE TABLE profiles (
        address    TEXT PRIMARY KEY,
        username   TEXT UNIQUE COLLATE NOCASE,
        avatar_url TEXT,
        is_public  INTEGER NOT NULL DEFAULT 1 CHECK (is_public IN (0,1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      )sql",

      // 3 — watchlist
      R"sql(
      CREATE TABLE watchlist (
        address  TEXT    NOT NULL,
        market   TEXT    NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (address, market)
      );

      CREATE TABLE recent_markets (
        address   TEXT    NOT NULL,
        market    TEXT    NOT NULL,
        viewed_at INTEGER NOT NULL,
        PRIMARY KEY (address, market)
      );
      )sql",

      // 4 — referrals. rebate_accruals is the ledger a future fee-sharing
      // policy writes to; nothing writes to it while no policy is active.
      R"sql(
      CREATE TABLE referral_codes (
        address    TEXT PRIMARY KEY,
        code       TEXT    NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE referrals (
        referee  TEXT PRIMARY KEY,
        referrer TEXT    NOT NULL,
        code     TEXT    NOT NULL,
        bound_at INTEGER NOT NULL
      );
      CREATE INDEX referrals_referrer ON referrals (referrer, bound_at DESC);

      CREATE TABLE rebate_accruals (
        id         INTEGER PRIMARY KEY,
        referrer   TEXT    NOT NULL,
        referee    TEXT    NOT NULL,
        fill_id    INTEGER NOT NULL UNIQUE REFERENCES fills (id),
        fee        INTEGER NOT NULL,
        rebate     INTEGER NOT NULL,
        policy_id  TEXT    NOT NULL,
        status     TEXT    NOT NULL CHECK (status IN ('accrued','payable','paid','void')),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX rebate_accruals_referrer ON rebate_accruals (referrer, status);
      )sql",

      // 5 — stop-loss / take-profit trigger configuration
      R"sql(
      CREATE TABLE triggers (
        id            INTEGER PRIMARY KEY,
        trader        TEXT    NOT NULL,
        market        TEXT    NOT NULL,
        kind          TEXT    NOT NULL CHECK (kind IN ('stop_loss','take_profit')),
        direction     TEXT    NOT NULL CHECK (direction IN ('long','short')),
        trigger_price INTEGER NOT NULL,
        size          INTEGER,
        status        TEXT    NOT NULL
                      CHECK (status IN ('not_armed','armed','triggered','cancelled','failed')),
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX triggers_trader ON triggers (trader, status);
      )sql",
  };
  return list;
}

}  // namespace

void migrate(Database& db) {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)");
  std::int64_t current = 0;
  {
    auto q = db.prepare("SELECT COALESCE(MAX(version), 0) FROM schema_migrations");
    q.step();
    current = q.get_int(0);
  }
  const auto& list = migrations();
  for (std::size_t i = static_cast<std::size_t>(current); i < list.size(); ++i) {
    Transaction tx(db);
    db.exec(list[i]);
    db.prepare("INSERT INTO schema_migrations (version) VALUES (?1)")
        .bind_int(1, static_cast<std::int64_t>(i + 1))
        .exec();
    tx.commit();
  }
}

}  // namespace leverink
