// Pure risk calculators. No I/O, no state: every function maps a venue
// MarketSpec plus user inputs to a result, or throws ApiError(400).
//
// MODEL: isolated margin, linear (quote-settled) perpetual.
//   equity(P)      = margin + direction * (P - entry) * size
//   maintenance(P) = maintenance_margin_rate * P * size
//   liquidation when equity(P) == maintenance(P)
// Funding payments, liquidation fees and cross-margin effects are NOT modelled,
// so every output is an estimate. If the venue uses tiered maintenance margin
// or a different liquidation rule, replace `estimate_liquidation` accordingly.
#pragma once

#include <optional>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "leverink/config.hpp"
#include "leverink/core/decimal.hpp"
#include "leverink/core/types.hpp"

namespace leverink::risk {

inline constexpr const char* kModelId = "isolated_linear_v1";

// ------------------------------------------------------------- liquidation
struct LiquidationInput {
  Direction direction = Direction::Long;
  Decimal entry_price;
  Decimal size;                       // in base units
  std::optional<Decimal> leverage;    // provide leverage or margin
  std::optional<Decimal> margin;
};
struct LiquidationResult {
  Decimal notional;
  Decimal margin;
  Decimal leverage;
  // nullopt: the position cannot be liquidated at any positive price.
  std::optional<Decimal> liquidation_price;
  std::optional<Decimal> distance_pct;   // from entry, always positive
};
LiquidationResult estimate_liquidation(const MarketSpec& spec, const LiquidationInput& in);

// ----------------------------------------------------------- position size
struct PositionSizeInput {
  Decimal equity;
  Decimal risk_pct;       // percent of equity to lose if the stop is hit
  Decimal entry_price;
  Decimal stop_price;
};
struct PositionSizeResult {
  Direction direction;    // inferred from stop vs entry
  Decimal risk_amount;
  Decimal stop_distance;
  Decimal stop_distance_pct;
  Decimal size;
  Decimal notional;
  Decimal required_leverage;      // notional / equity
  bool exceeds_max_leverage;
};
PositionSizeResult suggest_position_size(const MarketSpec& spec, const PositionSizeInput& in);

// ------------------------------------------------------------------ margin
struct MarginInput {
  Decimal entry_price;
  Decimal size;
  Decimal leverage;
  Decimal equity;
};
struct MarginResult {
  Decimal notional;
  Decimal initial_margin;
  Decimal maintenance_margin;
  Decimal available_margin;       // equity - initial margin; may be negative
  Decimal utilization_pct;        // initial margin / equity
  bool sufficient;
};
MarginResult compute_margin(const MarketSpec& spec, const MarginInput& in);

// --------------------------------------------------------------------- pnl
struct PnlInput {
  Direction direction = Direction::Long;
  Decimal entry_price;
  Decimal exit_price;
  Decimal size;
  Decimal leverage;
  bool entry_is_maker = false;
  bool exit_is_maker = false;
};
struct PnlResult {
  Decimal gross_pnl;
  Decimal entry_fee;
  Decimal exit_fee;
  Decimal net_pnl;
  Decimal margin;
  Decimal roe_pct;                // net pnl / margin
};
PnlResult estimate_pnl(const MarketSpec& spec, const PnlInput& in);

// ------------------------------------------------------------ serialisation
nlohmann::json to_json(const LiquidationResult& r);
nlohmann::json to_json(const PositionSizeResult& r);
nlohmann::json to_json(const MarginResult& r);
nlohmann::json to_json(const PnlResult& r);

// Wraps a calculator result with the estimate label, the model id, the spec
// values used and where they came from.
nlohmann::json estimate_envelope(const MarketSpec& spec, nlohmann::json result,
                                 std::vector<std::string> assumptions);

}  // namespace leverink::risk
