// Leaderboards and per-trader statistics, computed on demand from verified
// fills. Nothing here is cached, seeded or synthesised: with no fills the
// leaderboard is empty.
#pragma once

#include <optional>
#include <string>
#include <string_view>

#include <nlohmann/json.hpp>

#include "leverink/config.hpp"
#include "leverink/core/types.hpp"
#include "leverink/services/ingest_service.hpp"
#include "leverink/storage/database.hpp"

namespace leverink {

enum class Period { Weekly, Monthly, AllTime };
enum class SortBy { Pnl, Volume, Roi, Trades, WinRate };

std::optional<Period> parse_period(std::string_view s);
std::optional<SortBy> parse_sort(std::string_view s);
const char* to_string(Period p);
const char* to_string(SortBy s);

// Start of the current calendar week (Monday 00:00 UTC) or month, or 0.
std::int64_t window_start_ms(Period period, std::int64_t now_ms);

struct TraderStats {
  Decimal realized_pnl;     // venue-reported, before fees
  Decimal fees_paid;
  Decimal volume;           // sum of fill notionals
  std::int64_t trades = 0;  // fills
  std::int64_t closed_trades = 0;
  std::int64_t winning_trades = 0;
  std::optional<Decimal> margin_on_closed;
  std::int64_t closed_without_margin = 0;

  // Winning closed trades / closed trades. nullopt with no closed trades.
  std::optional<Decimal> win_rate_pct() const;
  // Realized PnL / margin committed to closed trades. nullopt unless the venue
  // supplied margin for every closed trade — never estimated.
  std::optional<Decimal> roi_pct() const;
  const char* roi_status() const;
  nlohmann::json to_json() const;
};

struct LeaderboardQuery {
  Period period = Period::Weekly;
  SortBy sort = SortBy::Pnl;
  std::string market;       // empty = all markets
  int min_trades = 1;
  int page = 1;
  int page_size = 25;
};

class LeaderboardService {
 public:
  static constexpr int kMaxPageSize = 100;

  LeaderboardService(Database& db, const Config& cfg, IngestService& ingest, Clock clock);

  nlohmann::json query(const LeaderboardQuery& q);
  TraderStats stats_for(std::string_view address, std::int64_t since_ms = 0);

 private:
  Database& db_;
  const Config& cfg_;
  IngestService& ingest_;
  Clock clock_;
};

}  // namespace leverink
