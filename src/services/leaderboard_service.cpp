#include "leverink/services/leaderboard_service.hpp"

#include <chrono>

namespace leverink {
namespace {

using nlohmann::json;

const Decimal kHundred = Decimal::from_int(100);

// Aggregates shared by the leaderboard and single-trader queries.
// Column order is relied on by read_stats().
constexpr const char* kAggregates =
    "SUM(realized_pnl) AS pnl, "
    "SUM(notional) AS volume, "
    "SUM(fee) AS fees, "
    "COUNT(*) AS trades, "
    "SUM(is_close) AS closes, "
    "SUM(CASE WHEN is_close = 1 AND realized_pnl > 0 THEN 1 ELSE 0 END) AS wins, "
    "SUM(CASE WHEN is_close = 1 THEN margin_used END) AS margin, "
    "SUM(CASE WHEN is_close = 1 AND margin_used IS NULL THEN 1 ELSE 0 END) AS margin_missing";

TraderStats read_stats(const Statement& q, int first_col) {
  TraderStats s;
  s.realized_pnl = q.get_dec(first_col);
  s.volume = q.get_dec(first_col + 1);
  s.fees_paid = q.get_dec(first_col + 2);
  s.trades = q.get_int(first_col + 3);
  s.closed_trades = q.get_int(first_col + 4);
  s.winning_trades = q.get_int(first_col + 5);
  s.margin_on_closed = q.get_opt_dec(first_col + 6);
  s.closed_without_margin = q.get_int(first_col + 7);
  return s;
}

json opt(const std::optional<Decimal>& d) { return d ? json(d->str()) : json(nullptr); }

}  // namespace

std::optional<Period> parse_period(std::string_view s) {
  if (s == "weekly") return Period::Weekly;
  if (s == "monthly") return Period::Monthly;
  if (s == "all") return Period::AllTime;
  return std::nullopt;
}

std::optional<SortBy> parse_sort(std::string_view s) {
  if (s == "pnl") return SortBy::Pnl;
  if (s == "volume") return SortBy::Volume;
  if (s == "roi") return SortBy::Roi;
  if (s == "trades") return SortBy::Trades;
  if (s == "win_rate") return SortBy::WinRate;
  return std::nullopt;
}

const char* to_string(Period p) {
  switch (p) {
    case Period::Weekly: return "weekly";
    case Period::Monthly: return "monthly";
    case Period::AllTime: return "all";
  }
  return "all";
}

const char* to_string(SortBy s) {
  switch (s) {
    case SortBy::Pnl: return "pnl";
    case SortBy::Volume: return "volume";
    case SortBy::Roi: return "roi";
    case SortBy::Trades: return "trades";
    case SortBy::WinRate: return "win_rate";
  }
  return "pnl";
}

std::int64_t window_start_ms(Period period, std::int64_t now_ms) {
  using namespace std::chrono;
  if (period == Period::AllTime) return 0;
  const sys_days today = floor<days>(sys_time<milliseconds>(milliseconds(now_ms)));
  sys_days start = today;
  if (period == Period::Weekly) {
    start = today - days(weekday(today).iso_encoding() - 1);  // back to Monday
  } else {
    const year_month_day ymd(today);
    start = sys_days(ymd.year() / ymd.month() / day(1));
  }
  return duration_cast<milliseconds>(start.time_since_epoch()).count();
}

// -------------------------------------------------------------- TraderStats
std::optional<Decimal> TraderStats::win_rate_pct() const {
  if (closed_trades <= 0) return std::nullopt;
  return Decimal::from_int(winning_trades) * kHundred / Decimal::from_int(closed_trades);
}

std::optional<Decimal> TraderStats::roi_pct() const {
  if (closed_trades <= 0 || closed_without_margin > 0) return std::nullopt;
  if (!margin_on_closed || !margin_on_closed->is_positive()) return std::nullopt;
  return realized_pnl * kHundred / *margin_on_closed;
}

const char* TraderStats::roi_status() const {
  if (closed_trades <= 0) return "no_closed_trades";
  if (closed_without_margin > 0 || !margin_on_closed || !margin_on_closed->is_positive())
    return "incomplete_margin_data";
  return "complete";
}

json TraderStats::to_json() const {
  return {{"realized_pnl", realized_pnl.str()},
          {"fees_paid", fees_paid.str()},
          {"net_pnl", (realized_pnl - fees_paid).str()},
          {"volume", volume.str()},
          {"trades", trades},
          {"closed_trades", closed_trades},
          {"winning_trades", winning_trades},
          {"win_rate_pct", opt(win_rate_pct())},
          {"roi_pct", opt(roi_pct())},
          {"roi_status", roi_status()}};
}

// ------------------------------------------------------- LeaderboardService
LeaderboardService::LeaderboardService(Database& db, const Config& cfg, IngestService& ingest,
                                       Clock clock)
    : db_(db), cfg_(cfg), ingest_(ingest), clock_(std::move(clock)) {}

TraderStats LeaderboardService::stats_for(std::string_view address, std::int64_t since_ms) {
  auto q = db_.prepare(std::string("SELECT COALESCE(SUM(realized_pnl), 0), "
                                   "COALESCE(SUM(notional), 0), COALESCE(SUM(fee), 0), COUNT(*), "
                                   "COALESCE(SUM(is_close), 0), "
                                   "COALESCE(SUM(CASE WHEN is_close = 1 AND realized_pnl > 0 "
                                   "THEN 1 ELSE 0 END), 0), "
                                   "SUM(CASE WHEN is_close = 1 THEN margin_used END), "
                                   "COALESCE(SUM(CASE WHEN is_close = 1 AND margin_used IS NULL "
                                   "THEN 1 ELSE 0 END), 0) "
                                   "FROM fills WHERE trader = ?1 AND executed_at >= ?2"));
  q.bind_text(1, address).bind_int(2, since_ms);
  q.step();
  return read_stats(q, 0);
}

json LeaderboardService::query(const LeaderboardQuery& in) {
  if (in.page < 1) throw ApiError::bad_request("page must be >= 1");
  if (in.page_size < 1 || in.page_size > kMaxPageSize)
    throw ApiError::bad_request("page_size must be between 1 and " +
                                std::to_string(kMaxPageSize));
  if (in.min_trades < 1) throw ApiError::bad_request("min_trades must be >= 1");
  if (!in.market.empty() && !cfg_.find_market(in.market))
    throw ApiError::bad_request("unknown market: " + in.market);

  const std::int64_t now = clock_();
  const std::int64_t since = window_start_ms(in.period, now);

  // Every fragment below is a compile-time constant chosen by enum; request
  // values only ever reach SQLite as bound parameters.
  const std::string cte = std::string("WITH agg AS (SELECT trader, ") + kAggregates +
                          " FROM fills WHERE executed_at >= ?1 AND (?2 = '' OR market = ?2) "
                          "GROUP BY trader HAVING COUNT(*) >= ?3) ";
  const char* filter = "";
  const char* order = "pnl DESC";
  json notes = json::array();
  switch (in.sort) {
    case SortBy::Pnl: break;
    case SortBy::Volume: order = "volume DESC"; break;
    case SortBy::Trades: order = "trades DESC"; break;
    case SortBy::WinRate:
      filter = "WHERE closes > 0 ";
      order = "CAST(wins AS REAL) / closes DESC, closes DESC";
      notes.push_back("Win rate ranking includes only traders with at least one closed trade.");
      break;
    case SortBy::Roi:
      filter = "WHERE closes > 0 AND margin_missing = 0 AND margin > 0 ";
      order = "CAST(pnl AS REAL) / margin DESC";
      notes.push_back("ROI = realized PnL / margin committed to closed trades. Traders with any "
                      "closed trade lacking venue margin data are excluded from this ranking.");
      break;
  }

  std::int64_t total = 0;
  {
    auto count = db_.prepare(cte + "SELECT COUNT(*) FROM agg " + filter);
    count.bind_int(1, since).bind_text(2, in.market).bind_int(3, in.min_trades);
    count.step();
    total = count.get_int(0);
  }

  const std::int64_t offset = static_cast<std::int64_t>(in.page - 1) * in.page_size;
  auto q = db_.prepare(cte +
                       "SELECT agg.trader, pnl, volume, fees, trades, closes, wins, margin, "
                       "margin_missing, p.username, p.avatar_url, COALESCE(p.is_public, 1) "
                       "FROM agg LEFT JOIN profiles p ON p.address = agg.trader " +
                       filter + "ORDER BY " + order + ", agg.trader ASC LIMIT ?4 OFFSET ?5");
  q.bind_int(1, since)
      .bind_text(2, in.market)
      .bind_int(3, in.min_trades)
      .bind_int(4, in.page_size)
      .bind_int(5, offset);

  json rows = json::array();
  std::int64_t rank = offset;
  while (q.step()) {
    ++rank;
    const std::string address = q.get_text(0);
    const TraderStats stats = read_stats(q, 1);
    const bool is_public = q.get_int(11) != 0;
    json row = {{"rank", rank}, {"hidden", !is_public}, {"stats", stats.to_json()}};
    if (is_public) {
      row["address"] = address;
      row["profile_path"] = "/trader/" + address;
      row["identity"] = {{"self_reported", true},
                         {"username", q.is_null(9) ? json(nullptr) : json(q.get_text(9))},
                         {"avatar_url", q.is_null(10) ? json(nullptr) : json(q.get_text(10))}};
    } else {
      // The trader opted out of public visibility: rank and stats only.
      row["address"] = nullptr;
      row["profile_path"] = nullptr;
      row["identity"] = nullptr;
    }
    rows.push_back(std::move(row));
  }

  return {{"period", to_string(in.period)},
          {"sort", to_string(in.sort)},
          {"market", in.market.empty() ? json(nullptr) : json(in.market)},
          {"min_trades", in.min_trades},
          {"window_start", since},
          {"generated_at", now},
          {"page", in.page},
          {"page_size", in.page_size},
          {"total", total},
          {"total_pages", (total + in.page_size - 1) / in.page_size},
          {"data_status", ingest_.data_status()},
          {"notes", notes},
          {"rows", rows}};
}

}  // namespace leverink
