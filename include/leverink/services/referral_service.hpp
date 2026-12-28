// Referral tracking. This module records who referred whom and reports
// verified facts about referred activity (users, volume, fees paid).
//
// It does NOT define a reward. Rebates are computed by a RebatePolicy, and
// the only policy that ships is InactiveRebatePolicy: until a real fee-sharing
// mechanism is implemented and verified, every rebate/earnings figure is
// reported as null with status "not_active" — never as zero, never invented.
#pragma once

#include <memory>
#include <optional>
#include <string>
#include <string_view>

#include <nlohmann/json.hpp>

#include "leverink/config.hpp"
#include "leverink/core/types.hpp"
#include "leverink/storage/database.hpp"

namespace leverink {

// Extension point for future trading-fee rebates. An active policy must be
// backed by an implemented, verified settlement mechanism, and is expected to
// write one row per referred fill to the rebate_accruals ledger.
class RebatePolicy {
 public:
  virtual ~RebatePolicy() = default;
  virtual std::string id() const = 0;
  virtual bool active() const = 0;
  // Rebate owed to the referrer for a referee fill that paid `fee`.
  virtual std::optional<Decimal> rebate_for_fee(Decimal fee) const = 0;
};

class InactiveRebatePolicy final : public RebatePolicy {
 public:
  std::string id() const override { return "inactive"; }
  bool active() const override { return false; }
  std::optional<Decimal> rebate_for_fee(Decimal) const override { return std::nullopt; }
};

class ReferralService {
 public:
  ReferralService(Database& db, const Config& cfg, std::shared_ptr<RebatePolicy> policy,
                  Clock clock);

  // Returns the user's referral code, creating it on first use.
  std::string ensure_code(std::string_view address);

  // Binds `referee` to the owner of `code`. One referrer per account, forever;
  // self-referral and mutual referral are rejected.
  void bind(std::string_view referee, std::string_view code);

  nlohmann::json summary(std::string_view address);
  nlohmann::json history(std::string_view address, int page, int page_size);

 private:
  nlohmann::json rebate_block(std::string_view referrer);

  Database& db_;
  const Config& cfg_;
  std::shared_ptr<RebatePolicy> policy_;
  Clock clock_;
};

}  // namespace leverink
