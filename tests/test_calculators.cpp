#include <doctest/doctest.h>

#include "leverink/risk/calculators.hpp"
#include "test_util.hpp"

using namespace leverink;
using namespace leverink::risk;

namespace {
Decimal D(const char* s) { return Decimal::must_parse(s); }
}  // namespace

TEST_CASE("liquidation estimate: isolated linear model") {
  const Config cfg = testutil::test_config();
  const MarketSpec& spec = *cfg.find_market("BTC-PERP");   // mmr 0.005

  LiquidationInput in;
  in.entry_price = D("100");
  in.size = D("1");
  in.leverage = D("10");

  SUBCASE("long: (notional - margin) / (size * (1 - mmr)) = 90 / 0.995") {
    in.direction = Direction::Long;
    const auto r = estimate_liquidation(spec, in);
    CHECK(r.margin == D("10"));
    REQUIRE(r.liquidation_price.has_value());
    CHECK(*r.liquidation_price > D("90.4522"));
    CHECK(*r.liquidation_price < D("90.4523"));
    // At the liquidation price, equity equals the maintenance requirement.
    const Decimal equity = r.margin + (*r.liquidation_price - in.entry_price) * in.size;
    const Decimal maintenance = *r.liquidation_price * in.size * spec.maintenance_margin_rate;
    CHECK((equity - maintenance).abs() < D("0.000001"));
  }
  SUBCASE("short: (notional + margin) / (size * (1 + mmr)) = 110 / 1.005") {
    in.direction = Direction::Short;
    const auto r = estimate_liquidation(spec, in);
    REQUIRE(r.liquidation_price.has_value());
    CHECK(*r.liquidation_price > D("109.4527"));
    CHECK(*r.liquidation_price < D("109.4528"));
  }
  SUBCASE("margin can be given instead of leverage") {
    in.leverage.reset();
    in.margin = D("20");
    const auto r = estimate_liquidation(spec, in);
    CHECK(r.leverage == D("5"));
  }
  SUBCASE("a fully collateralised long has no liquidation price") {
    in.leverage = D("1");
    CHECK_FALSE(estimate_liquidation(spec, in).liquidation_price.has_value());
  }
  SUBCASE("invalid inputs are rejected") {
    in.margin = D("10");  // both leverage and margin
    CHECK_THROWS_AS(estimate_liquidation(spec, in), ApiError);
    in.margin.reset();
    in.leverage = D("51");  // above max
    CHECK_THROWS_AS(estimate_liquidation(spec, in), ApiError);
    in.leverage = D("10");
    in.size = D("0");
    CHECK_THROWS_AS(estimate_liquidation(spec, in), ApiError);
  }
}

TEST_CASE("position size from risk budget and stop distance") {
  const Config cfg = testutil::test_config();
  const MarketSpec& spec = *cfg.find_market("BTC-PERP");

  PositionSizeInput in{D("10000"), D("1"), D("50000"), D("49000")};
  const auto r = suggest_position_size(spec, in);
  CHECK(r.direction == Direction::Long);
  CHECK(r.risk_amount == D("100"));
  CHECK(r.stop_distance == D("1000"));
  CHECK(r.size == D("0.1"));
  CHECK(r.notional == D("5000"));
  CHECK(r.required_leverage == D("0.5"));
  CHECK_FALSE(r.exceeds_max_leverage);

  in.stop_price = D("51000");
  CHECK(suggest_position_size(spec, in).direction == Direction::Short);

  in.stop_price = in.entry_price;
  CHECK_THROWS_AS(suggest_position_size(spec, in), ApiError);
}

TEST_CASE("margin requirements") {
  const Config cfg = testutil::test_config();
  const MarketSpec& spec = *cfg.find_market("ETH-PERP");

  const auto r = compute_margin(spec, {D("2000"), D("5"), D("10"), D("4000")});
  CHECK(r.notional == D("10000"));
  CHECK(r.initial_margin == D("1000"));
  CHECK(r.maintenance_margin == D("50"));
  CHECK(r.available_margin == D("3000"));
  CHECK(r.utilization_pct == D("25"));
  CHECK(r.sufficient);

  CHECK_FALSE(compute_margin(spec, {D("2000"), D("5"), D("10"), D("500")}).sufficient);
}

TEST_CASE("pnl estimate includes venue fees on both legs") {
  const Config cfg = testutil::test_config();
  const MarketSpec& spec = *cfg.find_market("BTC-PERP");   // taker 0.0005, maker 0.0002

  PnlInput in;
  in.direction = Direction::Long;
  in.entry_price = D("100");
  in.exit_price = D("110");
  in.size = D("2");
  in.leverage = D("10");

  auto r = estimate_pnl(spec, in);
  CHECK(r.gross_pnl == D("20"));
  CHECK(r.entry_fee == D("0.1"));
  CHECK(r.exit_fee == D("0.11"));
  CHECK(r.net_pnl == D("19.79"));
  CHECK(r.margin == D("20"));
  CHECK(r.roe_pct == D("98.95"));

  in.direction = Direction::Short;
  CHECK(estimate_pnl(spec, in).gross_pnl == D("-20"));

  in.exit_is_maker = true;
  CHECK(estimate_pnl(spec, in).exit_fee == D("0.044"));
}

TEST_CASE("config rejects a maintenance rate that liquidates at max leverage") {
  nlohmann::json j = {{"markets",
                       {{{"symbol", "BTC-PERP"},
                         {"base", "BTC"},
                         {"quote", "USD"},
                         {"max_leverage", "100"},
                         {"maintenance_margin_rate", "0.01"},
                         {"taker_fee_rate", "0.0005"},
                         {"maker_fee_rate", "0.0002"},
                         {"spec_source", "x"}}}}};
  CHECK_THROWS(parse_config(j));
}
