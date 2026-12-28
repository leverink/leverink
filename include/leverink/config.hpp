#pragma once

#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

#include <nlohmann/json.hpp>

#include "leverink/core/decimal.hpp"

namespace leverink {

// Contract specification for one perpetual market. Every value here must be
// copied from the trading venue's published specification; `spec_source`
// records where it came from and is echoed in calculator responses.
struct MarketSpec {
  std::string symbol;                 // e.g. "BTC-PERP"
  std::string base;                   // e.g. "BTC"
  std::string quote;                  // e.g. "USD"
  Decimal max_leverage;
  Decimal maintenance_margin_rate;    // fraction of notional, e.g. 0.005
  Decimal taker_fee_rate;             // fraction of notional
  Decimal maker_fee_rate;             // fraction of notional
  std::string spec_source;
};

// Product-level alert thresholds (not venue rules).
struct RiskThresholds {
  Decimal liquidation_distance_pct = Decimal::from_int(10);
  Decimal margin_utilization_pct = Decimal::from_int(80);
  Decimal unrealized_loss_pct = Decimal::from_int(50);
  Decimal effective_leverage = Decimal::from_int(10);
};

struct Config {
  std::string host = "127.0.0.1";
  int port = 8080;
  std::string public_base_url = "http://localhost:3000";
  std::vector<std::string> cors_allowed_origins;

  // Optional directory with the web client (index.html, app.js, ...). When
  // set, the server also serves the site; when empty it is API-only.
  std::string web_root;

  std::string database_path = "leverink.db";

  // Origins the web client may call directly for public market data
  // (added to the Content-Security-Policy connect-src directive).
  std::vector<std::string> market_data_origins = {"https://api.hyperliquid.xyz",
                                                  "wss://api.hyperliquid.xyz",
                                                  "https://rpc-gel.inkonchain.com",
                                                  "https://iris-api.circle.com"};

  // When set (>= 32 chars), sign-in is stateless: challenges and session
  // tokens are signed with this secret instead of being stored in the
  // database, so they work across multiple server instances. From
  // LEVERINK_SESSION_SECRET or the file named by LEVERINK_SESSION_SECRET_FILE.
  std::string session_secret;

  std::string auth_domain = "localhost";
  std::int64_t challenge_ttl_ms = 5 * 60 * 1000;
  std::int64_t session_ttl_ms = 7LL * 24 * 60 * 60 * 1000;

  std::vector<MarketSpec> markets;
  std::int64_t ticker_stale_after_ms = 15 * 1000;
  RiskThresholds risk;

  // Shared secret for the indexer -> /internal API. Read from the
  // LEVERINK_INGEST_KEY environment variable, never from the config file.
  std::string ingest_key;

  const MarketSpec* find_market(std::string_view symbol) const;
  // True if any market spec is still marked as an example placeholder.
  bool has_example_specs() const;
};

Config parse_config(const nlohmann::json& j);   // throws std::runtime_error
Config load_config(const std::string& path);    // file + environment

}  // namespace leverink
