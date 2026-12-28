#include "leverink/services/market_service.hpp"

namespace leverink {
namespace {

nlohmann::json opt(const std::optional<Decimal>& d) {
  return d ? nlohmann::json(d->str()) : nlohmann::json(nullptr);
}

}  // namespace

MarketService::MarketService(Database& db, const Config& cfg, Clock clock)
    : db_(db), cfg_(cfg), clock_(std::move(clock)) {}

const MarketSpec& MarketService::require_market(std::string_view symbol) const {
  const MarketSpec* spec = cfg_.find_market(symbol);
  if (!spec) throw ApiError::not_found("unknown market: " + std::string(symbol));
  return *spec;
}

void MarketService::upsert_ticker(const Ticker& t) {
  require_market(t.market);
  if (!t.mark_price.is_positive()) throw ApiError::bad_request("mark_price must be > 0");
  if (t.index_price && !t.index_price->is_positive())
    throw ApiError::bad_request("index_price must be > 0");
  if (t.volume_24h && t.volume_24h->is_negative())
    throw ApiError::bad_request("volume_24h cannot be negative");
  if (t.source.empty()) throw ApiError::bad_request("source is required");

  db_.prepare("INSERT INTO tickers (market, mark_price, index_price, change_24h_pct, "
              "funding_rate, volume_24h, updated_at, source) "
              "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT (market) DO UPDATE SET "
              "mark_price = excluded.mark_price, index_price = excluded.index_price, "
              "change_24h_pct = excluded.change_24h_pct, funding_rate = excluded.funding_rate, "
              "volume_24h = excluded.volume_24h, updated_at = excluded.updated_at, "
              "source = excluded.source")
      .bind_text(1, t.market)
      .bind_dec(2, t.mark_price)
      .bind_opt_dec(3, t.index_price)
      .bind_opt_dec(4, t.change_24h_pct)
      .bind_opt_dec(5, t.funding_rate)
      .bind_opt_dec(6, t.volume_24h)
      .bind_int(7, t.updated_at > 0 ? t.updated_at : clock_())
      .bind_text(8, t.source)
      .exec();
}

std::optional<Ticker> MarketService::ticker(std::string_view market) {
  auto q = db_.prepare("SELECT market, mark_price, index_price, change_24h_pct, funding_rate, "
                       "volume_24h, updated_at, source FROM tickers WHERE market = ?1");
  q.bind_text(1, market);
  if (!q.step()) return std::nullopt;
  Ticker t;
  t.market = q.get_text(0);
  t.mark_price = q.get_dec(1);
  t.index_price = q.get_opt_dec(2);
  t.change_24h_pct = q.get_opt_dec(3);
  t.funding_rate = q.get_opt_dec(4);
  t.volume_24h = q.get_opt_dec(5);
  t.updated_at = q.get_int(6);
  t.source = q.get_text(7);
  return t;
}

bool MarketService::is_stale(const Ticker& t) const {
  return clock_() - t.updated_at > cfg_.ticker_stale_after_ms;
}

std::optional<Ticker> MarketService::fresh_ticker(std::string_view market) {
  auto t = ticker(market);
  if (!t || is_stale(*t)) return std::nullopt;
  return t;
}

nlohmann::json MarketService::market_json(const MarketSpec& spec) {
  using nlohmann::json;
  json j = {{"symbol", spec.symbol},
            {"base", spec.base},
            {"quote", spec.quote},
            {"max_leverage", spec.max_leverage.str()},
            {"trade_path", "/trade/" + spec.symbol},
            {"ticker", nullptr}};
  if (const auto t = ticker(spec.symbol)) {
    j["ticker"] = {{"mark_price", t->mark_price.str()},
                   {"index_price", opt(t->index_price)},
                   {"change_24h_pct", opt(t->change_24h_pct)},
                   {"funding_rate", opt(t->funding_rate)},
                   {"volume_24h", opt(t->volume_24h)},
                   {"updated_at", t->updated_at},
                   {"stale", is_stale(*t)},
                   {"source", t->source}};
  }
  return j;
}

nlohmann::json MarketService::list_json() {
  nlohmann::json out = nlohmann::json::array();
  for (const auto& spec : cfg_.markets) out.push_back(market_json(spec));
  return out;
}

}  // namespace leverink
