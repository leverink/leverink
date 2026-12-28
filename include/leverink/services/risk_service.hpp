// Account-level risk: alerts over the user's indexed positions, and
// stop-loss / take-profit trigger configuration.
//
// IMPORTANT: this service stores trigger configuration. Whether a trigger is
// ever executed depends entirely on the TriggerExecutor. The default
// NoExecutionBackend executes nothing, so triggers stay "not_armed" and every
// response says so explicitly. Automatic protection is never implied.
#pragma once

#include <memory>
#include <optional>
#include <string>
#include <string_view>

#include <nlohmann/json.hpp>

#include "leverink/config.hpp"
#include "leverink/core/types.hpp"
#include "leverink/services/market_service.hpp"
#include "leverink/storage/database.hpp"

namespace leverink {

// Bridge to whatever actually places reduce-only orders on the venue
// (native venue trigger orders, a keeper, etc.).
class TriggerExecutor {
 public:
  virtual ~TriggerExecutor() = default;
  virtual std::string id() const = 0;
  virtual bool supported() const = 0;
  // Called after a trigger is stored/changed. Must throw on failure.
  virtual void arm(std::int64_t trigger_id) = 0;
  virtual void cancel(std::int64_t trigger_id) = 0;
};

class NoExecutionBackend final : public TriggerExecutor {
 public:
  std::string id() const override { return "none"; }
  bool supported() const override { return false; }
  void arm(std::int64_t) override {}
  void cancel(std::int64_t) override {}
};

struct TriggerInput {
  std::string market;
  std::string kind;                 // "stop_loss" | "take_profit"
  Direction direction = Direction::Long;   // direction of the protected position
  Decimal trigger_price;
  std::optional<Decimal> size;      // nullopt = entire position
};

class RiskService {
 public:
  RiskService(Database& db, const Config& cfg, MarketService& markets,
              std::shared_ptr<TriggerExecutor> executor, Clock clock);

  nlohmann::json alerts(std::string_view address);

  nlohmann::json list_triggers(std::string_view address);
  nlohmann::json create_trigger(std::string_view address, const TriggerInput& in);
  nlohmann::json update_trigger(std::string_view address, std::int64_t id,
                                std::optional<Decimal> trigger_price, bool set_size,
                                std::optional<Decimal> size);
  nlohmann::json cancel_trigger(std::string_view address, std::int64_t id);

 private:
  nlohmann::json execution_block() const;
  nlohmann::json trigger_json(std::int64_t id);
  // Returns a note when the price could not be checked against a live mark.
  std::optional<std::string> check_trigger_price(const std::string& market,
                                                 const std::string& kind, Direction direction,
                                                 Decimal price);

  Database& db_;
  const Config& cfg_;
  MarketService& markets_;
  std::shared_ptr<TriggerExecutor> executor_;
  Clock clock_;
};

}  // namespace leverink
