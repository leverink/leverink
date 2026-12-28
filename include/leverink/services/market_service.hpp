#pragma once

#include <optional>
#include <string>
#include <string_view>

#include <nlohmann/json.hpp>

#include "leverink/config.hpp"
#include "leverink/core/types.hpp"
#include "leverink/storage/database.hpp"

namespace leverink {

struct Ticker {
  std::string market;
  Decimal mark_price;
  std::optional<Decimal> index_price;
  std::optional<Decimal> change_24h_pct;
  std::optional<Decimal> funding_rate;
  std::optional<Decimal> volume_24h;
  std::int64_t updated_at = 0;
  std::string source;
};

class MarketService {
 public:
  MarketService(Database& db, const Config& cfg, Clock clock);

  void upsert_ticker(const Ticker& t);
  std::optional<Ticker> ticker(std::string_view market);
  // A ticker older than config.ticker_stale_after_ms is never treated as live.
  bool is_stale(const Ticker& t) const;
  std::optional<Ticker> fresh_ticker(std::string_view market);

  // Throws ApiError(404) for a market that is not configured.
  const MarketSpec& require_market(std::string_view symbol) const;

  // Market spec plus its latest ticker (or "ticker": null when none exists).
  nlohmann::json market_json(const MarketSpec& spec);
  nlohmann::json list_json();

 private:
  Database& db_;
  const Config& cfg_;
  Clock clock_;
};

}  // namespace leverink
