#include "leverink/services/watchlist_service.hpp"

namespace leverink {

using nlohmann::json;

WatchlistService::WatchlistService(Database& db, MarketService& markets, Clock clock)
    : db_(db), markets_(markets), clock_(std::move(clock)) {}

namespace {

void require_symbol(std::string_view market) {
  if (!is_valid_watch_symbol(market)) throw ApiError::bad_request("invalid market symbol");
}

}  // namespace

void WatchlistService::add(std::string_view address, std::string_view market) {
  require_symbol(market);
  {
    auto q = db_.prepare("SELECT COUNT(*) FROM watchlist WHERE address = ?1 AND market <> ?2");
    q.bind_text(1, address).bind_text(2, market);
    q.step();
    if (q.get_int(0) >= kMaxFavorites)
      throw ApiError::bad_request("watchlist is limited to " + std::to_string(kMaxFavorites) +
                                  " markets");
  }
  db_.prepare("INSERT OR IGNORE INTO watchlist (address, market, added_at) VALUES (?1, ?2, ?3)")
      .bind_text(1, address)
      .bind_text(2, market)
      .bind_int(3, clock_())
      .exec();
}

void WatchlistService::remove(std::string_view address, std::string_view market) {
  db_.prepare("DELETE FROM watchlist WHERE address = ?1 AND market = ?2")
      .bind_text(1, address)
      .bind_text(2, market)
      .exec();
}

void WatchlistService::record_view(std::string_view address, std::string_view market) {
  require_symbol(market);
  Transaction tx(db_);
  db_.prepare("INSERT INTO recent_markets (address, market, viewed_at) VALUES (?1, ?2, ?3) "
              "ON CONFLICT (address, market) DO UPDATE SET viewed_at = excluded.viewed_at")
      .bind_text(1, address)
      .bind_text(2, market)
      .bind_int(3, clock_())
      .exec();
  // Keep only the most recent kMaxRecent entries.
  db_.prepare("DELETE FROM recent_markets WHERE address = ?1 AND market NOT IN ("
              "SELECT market FROM recent_markets WHERE address = ?1 "
              "ORDER BY viewed_at DESC, market ASC LIMIT ?2)")
      .bind_text(1, address)
      .bind_int(2, kMaxRecent)
      .exec();
  tx.commit();
}

// Markets with a server-side spec carry their ticker; any other symbol is
// returned bare and the client joins it with its own market feed.
json WatchlistService::entry(const std::string& symbol) {
  try {
    return markets_.market_json(markets_.require_market(symbol));
  } catch (const ApiError&) {
    return {{"symbol", symbol}, {"ticker", nullptr}, {"trade_path", "/trade/" + symbol}};
  }
}

json WatchlistService::view(std::string_view address) {
  json favorites = json::array();
  json recent = json::array();
  {
    auto q = db_.prepare("SELECT market, added_at FROM watchlist WHERE address = ?1 "
                         "ORDER BY added_at ASC, market ASC");
    q.bind_text(1, address);
    while (q.step()) {
      json m = entry(q.get_text(0));
      m["added_at"] = q.get_int(1);
      favorites.push_back(std::move(m));
    }
  }
  {
    auto q = db_.prepare("SELECT r.market, r.viewed_at, w.market IS NOT NULL FROM recent_markets r "
                         "LEFT JOIN watchlist w ON w.address = r.address AND w.market = r.market "
                         "WHERE r.address = ?1 ORDER BY r.viewed_at DESC, r.market ASC");
    q.bind_text(1, address);
    while (q.step()) {
      json m = entry(q.get_text(0));
      m["viewed_at"] = q.get_int(1);
      m["is_favorite"] = q.get_int(2) != 0;
      recent.push_back(std::move(m));
    }
  }
  return {{"favorites", favorites}, {"recently_viewed", recent}};
}

}  // namespace leverink
