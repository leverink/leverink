// Public trader profiles. Responses keep two kinds of data strictly apart:
//   "verified"      — derived from indexed venue fills
//   "self_reported" — typed in by the account owner (username, avatar)
// Only data already public on the venue/chain is ever exposed, and owners can
// opt out of public visibility entirely.
#pragma once

#include <optional>
#include <string>
#include <string_view>

#include <nlohmann/json.hpp>

#include "leverink/config.hpp"
#include "leverink/core/types.hpp"
#include "leverink/services/ingest_service.hpp"
#include "leverink/services/leaderboard_service.hpp"
#include "leverink/storage/database.hpp"

namespace leverink {

class ProfileService {
 public:
  ProfileService(Database& db, const Config& cfg, LeaderboardService& leaderboard,
                 IngestService& ingest, Clock clock);

  // Owner view, including private settings.
  nlohmann::json own_profile(std::string_view address);

  // Accepts any of: "username" (string|null), "avatar_url" (string|null),
  // "is_public" (bool). Unknown keys are rejected.
  nlohmann::json update(std::string_view address, const nlohmann::json& patch);

  // Throws ApiError(404) if the profile is hidden and viewer is not the owner.
  nlohmann::json public_profile(std::string_view address,
                                const std::optional<std::string>& viewer);
  nlohmann::json trades(std::string_view address, const std::optional<std::string>& viewer,
                        int page, int page_size);

 private:
  void require_visible(const std::string& address, const std::optional<std::string>& viewer);
  nlohmann::json build(const std::string& address);

  Database& db_;
  const Config& cfg_;
  LeaderboardService& leaderboard_;
  IngestService& ingest_;
  Clock clock_;
};

}  // namespace leverink
