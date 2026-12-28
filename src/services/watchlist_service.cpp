#include "leverink/services/watchlist_service.hpp"

namespace leverink {

using nlohmann::json;

WatchlistService::WatchlistService(Database& db, MarketService& markets, Clock clock)
    : db_(db), markets_(markets), clock_(std::move(clock)) {}

void WatchlistService::add(std::string_view address, std::string_view market) {
  markets_.require_market(market);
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
  markets_.require_market(market);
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

json WatchlistService::view(std::string_view address) {
  json favorites = json::array();
  json recent = json::array();
  {
    auto q = db_.prepare("SELECT market, added_at FROM watchlist WHERE address = ?1 "
                         "ORDER BY added_at ASC, market ASC");
    q.bind_text(1, address);
    while (q.step()) {
      // A market removed from config stays stored but is not shown.
      const MarketSpec* spec = nullptr;
      try {
        spec = &markets_.require_market(q.get_text(0));
      } catch (const ApiError&) {
        continue;
      }
      json m = markets_.market_json(*spec);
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
      const MarketSpec* spec = nullptr;
      try {
        spec = &markets_.require_market(q.get_text(0));
      } catch (const ApiError&) {
        continue;
      }
      json m = markets_.market_json(*spec);
      m["viewed_at"] = q.get_int(1);
      m["is_favorite"] = q.get_int(2) != 0;
      recent.push_back(std::move(m));
    }
  }
  return {{"favorites", favorites}, {"recently_viewed", recent}};
}

}  // namespace leverink
