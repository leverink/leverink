#pragma once

#include <memory>

#include "leverink/config.hpp"
#include "leverink/services/auth_service.hpp"
#include "leverink/services/ingest_service.hpp"
#include "leverink/services/leaderboard_service.hpp"
#include "leverink/services/market_service.hpp"
#include "leverink/services/profile_service.hpp"
#include "leverink/services/referral_service.hpp"
#include "leverink/services/risk_service.hpp"
#include "leverink/services/watchlist_service.hpp"
#include "leverink/storage/database.hpp"

namespace leverink {

struct Services {
  Database& db;
  const Config& cfg;
  AuthService& auth;
  IngestService& ingest;
  MarketService& markets;
  LeaderboardService& leaderboard;
  ProfileService& profiles;
  WatchlistService& watchlist;
  ReferralService& referrals;
  RiskService& risk;
};

// JSON REST API. See docs/API.md for the endpoint reference.
class ApiServer {
 public:
  explicit ApiServer(Services services);
  ~ApiServer();

  // Blocks until stop() is called. Returns false if the socket could not bind.
  bool listen();
  void stop();

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

}  // namespace leverink
