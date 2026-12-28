#include "leverink/risk/calculators.hpp"

namespace leverink::risk {
namespace {

const Decimal kOne = Decimal::from_int(1);
const Decimal kHundred = Decimal::from_int(100);

void require_positive(Decimal v, const char* name) {
  if (!v.is_positive()) throw ApiError::bad_request(std::string(name) + " must be greater than 0");
}

void require_leverage(const MarketSpec& spec, Decimal leverage) {
  if (leverage < kOne) throw ApiError::bad_request("leverage must be at least 1");
  if (leverage > spec.max_leverage)
    throw ApiError::bad_request("leverage exceeds the " + spec.symbol + " maximum of " +
                                spec.max_leverage.str() + "x");
}

Decimal sign(Direction d) { return d == Direction::Long ? kOne : -kOne; }

}  // namespace

LiquidationResult estimate_liquidation(const MarketSpec& spec, const LiquidationInput& in) {
  require_positive(in.entry_price, "entry_price");
  require_positive(in.size, "size");
  if (in.leverage.has_value() == in.margin.has_value())
    throw ApiError::bad_request("provide exactly one of leverage or margin");

  LiquidationResult r;
  r.notional = in.entry_price * in.size;
  if (in.leverage) {
    require_leverage(spec, *in.leverage);
    r.leverage = *in.leverage;
    r.margin = r.notional / r.leverage;
  } else {
    require_positive(*in.margin, "margin");
    r.margin = *in.margin;
    r.leverage = r.notional / r.margin;
    if (r.leverage > spec.max_leverage)
      throw ApiError::bad_request("margin implies leverage above the " + spec.symbol +
                                  " maximum of " + spec.max_leverage.str() + "x");
  }

  const Decimal mmr = spec.maintenance_margin_rate;
  if (r.margin <= r.notional * mmr)
    throw ApiError::bad_request("margin is at or below the maintenance requirement at entry");

  if (in.direction == Direction::Long) {
    // margin + (P - entry) * size = mmr * P * size
    const Decimal numerator = r.notional - r.margin;
    if (numerator.is_positive()) r.liquidation_price = numerator / (in.size * (kOne - mmr));
  } else {
    // margin + (entry - P) * size = mmr * P * size
    r.liquidation_price = (r.notional + r.margin) / (in.size * (kOne + mmr));
  }
  if (r.liquidation_price)
    r.distance_pct = (*r.liquidation_price - in.entry_price).abs() / in.entry_price * kHundred;
  return r;
}

PositionSizeResult suggest_position_size(const MarketSpec& spec, const PositionSizeInput& in) {
  require_positive(in.equity, "equity");
  require_positive(in.risk_pct, "risk_pct");
  require_positive(in.entry_price, "entry_price");
  require_positive(in.stop_price, "stop_price");
  if (in.risk_pct > kHundred) throw ApiError::bad_request("risk_pct cannot exceed 100");
  if (in.stop_price == in.entry_price)
    throw ApiError::bad_request("stop_price must differ from entry_price");

  PositionSizeResult r;
  r.direction = in.stop_price < in.entry_price ? Direction::Long : Direction::Short;
  r.risk_amount = in.equity * in.risk_pct / kHundred;
  r.stop_distance = (in.entry_price - in.stop_price).abs();
  r.stop_distance_pct = r.stop_distance / in.entry_price * kHundred;
  r.size = r.risk_amount / r.stop_distance;
  r.notional = r.size * in.entry_price;
  r.required_leverage = r.notional / in.equity;
  r.exceeds_max_leverage = r.required_leverage > spec.max_leverage;
  return r;
}

MarginResult compute_margin(const MarketSpec& spec, const MarginInput& in) {
  require_positive(in.entry_price, "entry_price");
  require_positive(in.size, "size");
  require_positive(in.equity, "equity");
  require_leverage(spec, in.leverage);

  MarginResult r;
  r.notional = in.entry_price * in.size;
  r.initial_margin = r.notional / in.leverage;
  r.maintenance_margin = r.notional * spec.maintenance_margin_rate;
  r.available_margin = in.equity - r.initial_margin;
  r.utilization_pct = r.initial_margin / in.equity * kHundred;
  r.sufficient = !r.available_margin.is_negative();
  return r;
}

PnlResult estimate_pnl(const MarketSpec& spec, const PnlInput& in) {
  require_positive(in.entry_price, "entry_price");
  require_positive(in.exit_price, "exit_price");
  require_positive(in.size, "size");
  require_leverage(spec, in.leverage);

  PnlResult r;
  r.gross_pnl = (in.exit_price - in.entry_price) * in.size * sign(in.direction);
  r.entry_fee = in.entry_price * in.size *
                (in.entry_is_maker ? spec.maker_fee_rate : spec.taker_fee_rate);
  r.exit_fee =
      in.exit_price * in.size * (in.exit_is_maker ? spec.maker_fee_rate : spec.taker_fee_rate);
  r.net_pnl = r.gross_pnl - r.entry_fee - r.exit_fee;
  r.margin = in.entry_price * in.size / in.leverage;
  r.roe_pct = r.net_pnl / r.margin * kHundred;
  return r;
}

// ------------------------------------------------------------ serialisation
using nlohmann::json;

json to_json(const LiquidationResult& r) {
  json j = {{"notional", r.notional.str()},
            {"margin", r.margin.str()},
            {"leverage", r.leverage.str()},
            {"estimated_liquidation_price", nullptr},
            {"distance_from_entry_pct", nullptr}};
  if (r.liquidation_price) j["estimated_liquidation_price"] = r.liquidation_price->str();
  if (r.distance_pct) j["distance_from_entry_pct"] = r.distance_pct->str();
  return j;
}

json to_json(const PositionSizeResult& r) {
  return {{"direction", to_string(r.direction)},
          {"risk_amount", r.risk_amount.str()},
          {"stop_distance", r.stop_distance.str()},
          {"stop_distance_pct", r.stop_distance_pct.str()},
          {"suggested_size", r.size.str()},
          {"notional", r.notional.str()},
          {"required_leverage", r.required_leverage.str()},
          {"exceeds_max_leverage", r.exceeds_max_leverage}};
}

json to_json(const MarginResult& r) {
  return {{"notional", r.notional.str()},
          {"initial_margin", r.initial_margin.str()},
          {"maintenance_margin", r.maintenance_margin.str()},
          {"available_margin", r.available_margin.str()},
          {"margin_utilization_pct", r.utilization_pct.str()},
          {"sufficient_equity", r.sufficient}};
}

json to_json(const PnlResult& r) {
  return {{"gross_pnl", r.gross_pnl.str()},
          {"entry_fee", r.entry_fee.str()},
          {"exit_fee", r.exit_fee.str()},
          {"total_fees", (r.entry_fee + r.exit_fee).str()},
          {"estimated_net_pnl", r.net_pnl.str()},
          {"margin", r.margin.str()},
          {"return_on_margin_pct", r.roe_pct.str()}};
}

json estimate_envelope(const MarketSpec& spec, json result, std::vector<std::string> assumptions) {
  return {{"is_estimate", true},
          {"model", kModelId},
          {"market", spec.symbol},
          {"result", std::move(result)},
          {"spec_used",
           {{"max_leverage", spec.max_leverage.str()},
            {"maintenance_margin_rate", spec.maintenance_margin_rate.str()},
            {"taker_fee_rate", spec.taker_fee_rate.str()},
            {"maker_fee_rate", spec.maker_fee_rate.str()},
            {"source", spec.spec_source}}},
          {"assumptions", std::move(assumptions)}};
}

}  // namespace leverink::risk
