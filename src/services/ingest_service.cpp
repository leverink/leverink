#include "leverink/services/ingest_service.hpp"

namespace leverink {
namespace {

void require_source(const std::string& source) {
  if (source.empty() || source.size() > 64)
    throw ApiError::bad_request("source must be 1-64 characters");
}

std::string require_trader(const std::string& trader) {
  auto a = normalize_address(trader);
  if (!a) throw ApiError::bad_request("invalid trader address: " + trader);
  return *a;
}

}  // namespace

IngestService::IngestService(Database& db, const Config& cfg, Clock clock)
    : db_(db), cfg_(cfg), clock_(std::move(clock)) {}

IngestResult IngestService::ingest_fills(const std::string& source,
                                         const std::vector<FillInput>& fills) {
  require_source(source);
  const std::int64_t now = clock_();
  IngestResult result;

  Transaction tx(db_);
  auto insert = db_.prepare(
      "INSERT OR IGNORE INTO fills (venue_fill_id, trader, market, side, price, size, notional, "
      "fee, realized_pnl, is_close, margin_used, executed_at, source, ingested_at) "
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)");

  for (const auto& f : fills) {
    if (f.venue_fill_id.empty() || f.venue_fill_id.size() > 128)
      throw ApiError::bad_request("venue_fill_id must be 1-128 characters");
    const std::string trader = require_trader(f.trader);
    if (!cfg_.find_market(f.market))
      throw ApiError::bad_request("unsupported market: " + f.market);
    if (f.side != "buy" && f.side != "sell")
      throw ApiError::bad_request("side must be \"buy\" or \"sell\"");
    if (!f.price.is_positive() || !f.size.is_positive())
      throw ApiError::bad_request("price and size must be greater than 0");
    if (f.margin_used && !f.margin_used->is_positive())
      throw ApiError::bad_request("margin_used must be greater than 0 when present");
    if (f.executed_at <= 0) throw ApiError::bad_request("executed_at must be a Unix ms timestamp");
    if (!f.is_close && !f.realized_pnl.is_zero())
      throw ApiError::bad_request("realized_pnl must be 0 for fills that do not close size");

    insert.reset();
    insert.bind_text(1, f.venue_fill_id)
        .bind_text(2, trader)
        .bind_text(3, f.market)
        .bind_text(4, f.side)
        .bind_dec(5, f.price)
        .bind_dec(6, f.size)
        .bind_dec(7, f.price * f.size)
        .bind_dec(8, f.fee)
        .bind_dec(9, f.realized_pnl)
        .bind_int(10, f.is_close ? 1 : 0)
        .bind_opt_dec(11, f.margin_used)
        .bind_int(12, f.executed_at)
        .bind_text(13, source)
        .bind_int(14, now);
    insert.exec();
    if (db_.changes() > 0)
      ++result.inserted;
    else
      ++result.duplicates;
  }
  tx.commit();
  return result;
}

void IngestService::replace_positions(const std::string& source, const std::string& trader_in,
                                      const AccountInput& account,
                                      const std::vector<PositionInput>& positions) {
  require_source(source);
  const std::string trader = require_trader(trader_in);
  const std::int64_t now = clock_();
  if (account.equity.is_negative() || account.margin_used.is_negative())
    throw ApiError::bad_request("account equity and margin_used cannot be negative");

  Transaction tx(db_);
  db_.prepare("DELETE FROM positions WHERE trader = ?1").bind_text(1, trader).exec();
  auto insert = db_.prepare(
      "INSERT INTO positions (trader, market, direction, size, entry_price, margin, "
      "liquidation_price, updated_at, source) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)");
  for (const auto& p : positions) {
    if (!cfg_.find_market(p.market))
      throw ApiError::bad_request("unsupported market: " + p.market);
    if (!p.size.is_positive() || !p.entry_price.is_positive() || !p.margin.is_positive())
      throw ApiError::bad_request("position size, entry_price and margin must be greater than 0");
    insert.reset();
    insert.bind_text(1, trader)
        .bind_text(2, p.market)
        .bind_text(3, to_string(p.direction))
        .bind_dec(4, p.size)
        .bind_dec(5, p.entry_price)
        .bind_dec(6, p.margin)
        .bind_opt_dec(7, p.liquidation_price)
        .bind_int(8, now)
        .bind_text(9, source);
    insert.exec();
  }
  db_.prepare("INSERT INTO accounts (trader, equity, margin_used, updated_at, source) "
              "VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (trader) DO UPDATE SET "
              "equity = excluded.equity, margin_used = excluded.margin_used, "
              "updated_at = excluded.updated_at, source = excluded.source")
      .bind_text(1, trader)
      .bind_dec(2, account.equity)
      .bind_dec(3, account.margin_used)
      .bind_int(4, now)
      .bind_text(5, source)
      .exec();
  tx.commit();
}

void IngestService::set_sync_state(const std::string& source, std::int64_t synced_through,
                                   bool backfill_complete) {
  require_source(source);
  if (synced_through < 0) throw ApiError::bad_request("synced_through cannot be negative");
  db_.prepare("INSERT INTO sync_state (source, synced_through, backfill_complete, updated_at) "
              "VALUES (?1, ?2, ?3, ?4) ON CONFLICT (source) DO UPDATE SET "
              "synced_through = excluded.synced_through, "
              "backfill_complete = excluded.backfill_complete, updated_at = excluded.updated_at")
      .bind_text(1, source)
      .bind_int(2, synced_through)
      .bind_int(3, backfill_complete ? 1 : 0)
      .bind_int(4, clock_())
      .exec();
}

nlohmann::json IngestService::data_status() {
  using nlohmann::json;
  json sources = json::array();
  bool complete = true;
  auto q = db_.prepare(
      "SELECT source, synced_through, backfill_complete FROM sync_state ORDER BY source");
  while (q.step()) {
    const bool done = q.get_int(2) != 0;
    complete = complete && done;
    sources.push_back({{"source", q.get_text(0)},
                       {"synced_through", q.get_int(1)},
                       {"backfill_complete", done}});
  }
  if (sources.empty()) {
    return {{"verified", true},
            {"complete", false},
            {"sources", sources},
            {"note", "The indexer has not reported its sync state; completeness is unknown."}};
  }
  json out = {{"verified", true}, {"complete", complete}, {"sources", sources}};
  if (!complete)
    out["note"] = "Historical backfill is still in progress; statistics are incomplete.";
  return out;
}

}  // namespace leverink
