// Per-account market watchlist and recently viewed markets. Clients that are
// not signed in keep the same structure in local storage and call
// PUT /v1/watchlist/{market} for each entry after sign-in to merge.
#pragma once

#include <string>
#include <string_view>

#include <nlohmann/json.hpp>

#include "leverink/core/types.hpp"
#include "leverink/services/market_service.hpp"
#include "leverink/storage/database.hpp"

namespace leverink {

class WatchlistService {
 public:
  static constexpr int kMaxFavorites = 100;
  static constexpr int kMaxRecent = 12;

  WatchlistService(Database& db, MarketService& markets, Clock clock);

  void add(std::string_view address, std::string_view market);
  void remove(std::string_view address, std::string_view market);
  void record_view(std::string_view address, std::string_view market);
  // {"favorites": [...], "recently_viewed": [...]} with live ticker data.
  nlohmann::json view(std::string_view address);

 private:
  nlohmann::json entry(const std::string& symbol);

  Database& db_;
  MarketService& markets_;
  Clock clock_;
};

}  // namespace leverink
