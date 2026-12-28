#include "leverink/services/risk_service.hpp"

#include <vector>

#include "leverink/risk/calculators.hpp"

namespace leverink {
namespace {

using nlohmann::json;

const Decimal kHundred = Decimal::from_int(100);
const Decimal kTwo = Decimal::from_int(2);

json alert(const char* type, const char* severity, const json& market, std::string message,
           Decimal value, Decimal threshold, bool estimate) {
  return {{"type", type},
          {"severity", severity},
          {"market", market},
          {"message", std::move(message)},
          {"value", value.str()},
          {"threshold", threshold.str()},
          {"is_estimate", estimate}};
}

}  // namespace

RiskService::RiskService(Database& db, const Config& cfg, MarketService& markets,
                         std::shared_ptr<TriggerExecutor> executor, Clock clock)
    : db_(db), cfg_(cfg), markets_(markets), executor_(std::move(executor)),
      clock_(std::move(clock)) {
  if (!executor_) executor_ = std::make_shared<NoExecutionBackend>();
}

// ------------------------------------------------------------------- alerts
json RiskService::alerts(std::string_view address) {
  const RiskThresholds& th = cfg_.risk;
  json alerts = json::array();
  json unevaluated = json::array();
  json positions = json::array();
  Decimal total_notional;
  bool notional_complete = true;

  auto q = db_.prepare("SELECT market, direction, size, entry_price, margin, liquidation_price, "
                       "updated_at FROM positions WHERE trader = ?1 ORDER BY market");
  q.bind_text(1, address);
  while (q.step()) {
    const std::string market = q.get_text(0);
    const Direction dir = parse_direction(q.get_text(1)).value_or(Direction::Long);
    const Decimal size = q.get_dec(2);
    const Decimal entry = q.get_dec(3);
    const Decimal margin = q.get_dec(4);
    const std::optional<Decimal> venue_liq = q.get_opt_dec(5);

    const auto ticker = markets_.fresh_ticker(market);
    if (!ticker) {
      // Without a live mark price nothing can be said about this position.
      notional_complete = false;
      unevaluated.push_back({{"market", market}, {"reason", "no live mark price"}});
      continue;
    }
    const Decimal mark = ticker->mark_price;
    const Decimal notional = mark * size;
    total_notional += notional;
    const Decimal upnl = (dir == Direction::Long ? mark - entry : entry - mark) * size;

    // Prefer the venue's own liquidation price; fall back to the model.
    std::optional<Decimal> liq = venue_liq;
    bool liq_estimated = false;
    if (!liq) {
      if (const MarketSpec* spec = cfg_.find_market(market)) {
        try {
          risk::LiquidationInput in;
          in.direction = dir;
          in.entry_price = entry;
          in.size = size;
          in.margin = margin;
          liq = risk::estimate_liquidation(*spec, in).liquidation_price;
          liq_estimated = true;
        } catch (const ApiError&) {
          // Inputs outside the model's domain: leave liquidation unknown.
        }
      }
    }

    positions.push_back(
        {{"market", market},
         {"direction", to_string(dir)},
         {"size", size.str()},
         {"entry_price", entry.str()},
         {"mark_price", mark.str()},
         {"margin", margin.str()},
         {"unrealized_pnl_estimate", upnl.str()},
         {"liquidation_price", liq ? json(liq->str()) : json(nullptr)},
         {"liquidation_price_source",
          !liq ? json(nullptr) : json(liq_estimated ? "estimate" : "venue")}});

    if (liq) {
      const bool breached = dir == Direction::Long ? mark <= *liq : mark >= *liq;
      const Decimal distance = breached ? Decimal() : (mark - *liq).abs() / mark * kHundred;
      if (distance <= th.liquidation_distance_pct) {
        const bool critical = distance <= th.liquidation_distance_pct / kTwo;
        alerts.push_back(alert("approaching_liquidation", critical ? "critical" : "warning",
                               market,
                               market + " mark price is " + distance.str() +
                                   "% from the " + (liq_estimated ? "estimated " : "") +
                                   "liquidation price",
                               distance, th.liquidation_distance_pct, liq_estimated));
      }
    }
    if (upnl.is_negative()) {
      const Decimal loss_pct = -upnl / margin * kHundred;
      if (loss_pct >= th.unrealized_loss_pct)
        alerts.push_back(alert("significant_unrealized_loss", "warning", market,
                               market + " unrealized loss is " + loss_pct.str() +
                                   "% of position margin",
                               loss_pct, th.unrealized_loss_pct, true));
    }
  }

  json account = nullptr;
  {
    auto a = db_.prepare("SELECT equity, margin_used, updated_at FROM accounts WHERE trader = ?1");
    a.bind_text(1, address);
    if (a.step()) {
      const Decimal equity = a.get_dec(0);
      const Decimal margin_used = a.get_dec(1);
      account = {{"equity", equity.str()},
                 {"margin_used", margin_used.str()},
                 {"updated_at", a.get_int(2)}};
      if (equity.is_positive()) {
        const Decimal utilization = margin_used / equity * kHundred;
        account["margin_utilization_pct"] = utilization.str();
        if (utilization >= th.margin_utilization_pct)
          alerts.push_back(alert("high_margin_utilization", "warning", nullptr,
                                 "Margin utilization is " + utilization.str() + "%",
                                 utilization, th.margin_utilization_pct, false));
        if (notional_complete) {
          const Decimal eff = total_notional / equity;
          account["effective_leverage"] = eff.str();
          if (eff >= th.effective_leverage)
            alerts.push_back(alert("position_exposure", "warning", nullptr,
                                   "Total exposure is " + eff.str() + "x account equity", eff,
                                   th.effective_leverage, true));
        }
      } else if (!positions.empty()) {
        alerts.push_back(alert("high_margin_utilization", "critical", nullptr,
                               "Account equity is zero with open positions", Decimal(),
                               th.margin_utilization_pct, false));
      }
    }
  }

  return {{"evaluated_at", clock_()},
          {"alerts", alerts},
          {"positions", positions},
          {"account", account},
          {"unevaluated", unevaluated},
          {"thresholds",
           {{"liquidation_distance_pct", th.liquidation_distance_pct.str()},
            {"margin_utilization_pct", th.margin_utilization_pct.str()},
            {"unrealized_loss_pct", th.unrealized_loss_pct.str()},
            {"effective_leverage", th.effective_leverage.str()}}},
          {"disclaimer",
           "Alerts are informational and computed from the last indexed snapshot. They are "
           "not a guarantee and do not close or protect positions."}};
}

// ----------------------------------------------------------------- triggers
json RiskService::execution_block() const {
  if (executor_->supported())
    return {{"supported", true}, {"backend", executor_->id()}};
  return {{"supported", false},
          {"backend", executor_->id()},
          {"warning",
           "Triggers are saved but NOT executed automatically: no execution backend is "
           "connected. Your position is not protected by these settings."}};
}

json RiskService::trigger_json(std::int64_t id) {
  auto q = db_.prepare("SELECT id, market, kind, direction, trigger_price, size, status, "
                       "created_at, updated_at FROM triggers WHERE id = ?1");
  q.bind_int(1, id);
  if (!q.step()) throw ApiError::not_found("trigger not found");
  return {{"id", q.get_int(0)},
          {"market", q.get_text(1)},
          {"kind", q.get_text(2)},
          {"direction", q.get_text(3)},
          {"trigger_price", q.get_dec(4).str()},
          {"size", q.is_null(5) ? json(nullptr) : json(q.get_dec(5).str())},
          {"status", q.get_text(6)},
          {"created_at", q.get_int(7)},
          {"updated_at", q.get_int(8)}};
}

std::optional<std::string> RiskService::check_trigger_price(const std::string& market,
                                                            const std::string& kind,
                                                            Direction direction, Decimal price) {
  if (!price.is_positive()) throw ApiError::bad_request("trigger_price must be greater than 0");
  const auto ticker = markets_.fresh_ticker(market);
  if (!ticker) return "No live mark price was available to sanity-check the trigger price.";

  // A stop-loss sits on the losing side of the mark, a take-profit on the winning side.
  const bool must_be_below = (kind == "stop_loss") == (direction == Direction::Long);
  if (must_be_below && price >= ticker->mark_price)
    throw ApiError::bad_request("trigger_price must be below the current mark price (" +
                                ticker->mark_price.str() + ") for this trigger");
  if (!must_be_below && price <= ticker->mark_price)
    throw ApiError::bad_request("trigger_price must be above the current mark price (" +
                                ticker->mark_price.str() + ") for this trigger");
  return std::nullopt;
}

json RiskService::list_triggers(std::string_view address) {
  json list = json::array();
  std::vector<std::int64_t> ids;
  {
    auto q = db_.prepare("SELECT id FROM triggers WHERE trader = ?1 AND status <> 'cancelled' "
                         "ORDER BY created_at DESC, id DESC");
    q.bind_text(1, address);
    while (q.step()) ids.push_back(q.get_int(0));
  }
  for (const auto id : ids) list.push_back(trigger_json(id));
  return {{"execution", execution_block()}, {"triggers", list}};
}

json RiskService::create_trigger(std::string_view address, const TriggerInput& in) {
  markets_.require_market(in.market);
  if (in.kind != "stop_loss" && in.kind != "take_profit")
    throw ApiError::bad_request("kind must be \"stop_loss\" or \"take_profit\"");
  if (in.size && !in.size->is_positive())
    throw ApiError::bad_request("size must be greater than 0 when provided");
  const auto note = check_trigger_price(in.market, in.kind, in.direction, in.trigger_price);

  {
    auto q = db_.prepare("SELECT 1 FROM triggers WHERE trader = ?1 AND market = ?2 AND kind = ?3 "
                         "AND status IN ('not_armed', 'armed')");
    q.bind_text(1, address).bind_text(2, in.market).bind_text(3, in.kind);
    if (q.step())
      throw ApiError::conflict("an active " + in.kind + " already exists for " + in.market +
                               "; edit or cancel it instead");
  }

  const std::int64_t now = clock_();
  Transaction tx(db_);
  db_.prepare("INSERT INTO triggers (trader, market, kind, direction, trigger_price, size, "
              "status, created_at, updated_at) "
              "VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'not_armed', ?7, ?7)")
      .bind_text(1, address)
      .bind_text(2, in.market)
      .bind_text(3, in.kind)
      .bind_text(4, to_string(in.direction))
      .bind_dec(5, in.trigger_price)
      .bind_opt_dec(6, in.size)
      .bind_int(7, now)
      .exec();
  const std::int64_t id = db_.last_insert_rowid();
  if (executor_->supported()) {
    executor_->arm(id);  // throws -> rollback, nothing is stored
    db_.prepare("UPDATE triggers SET status = 'armed' WHERE id = ?1").bind_int(1, id).exec();
  }
  tx.commit();

  json out = {{"execution", execution_block()}, {"trigger", trigger_json(id)}};
  if (note) out["price_check_note"] = *note;
  return out;
}

json RiskService::update_trigger(std::string_view address, std::int64_t id,
                                 std::optional<Decimal> trigger_price, bool set_size,
                                 std::optional<Decimal> size) {
  if (!trigger_price && !set_size)
    throw ApiError::bad_request("provide trigger_price and/or size");

  std::string market, kind;
  Direction direction = Direction::Long;
  {
    auto q = db_.prepare("SELECT market, kind, direction, status FROM triggers "
                         "WHERE id = ?1 AND trader = ?2");
    q.bind_int(1, id).bind_text(2, address);
    if (!q.step()) throw ApiError::not_found("trigger not found");
    const std::string status = q.get_text(3);
    if (status != "not_armed" && status != "armed")
      throw ApiError::conflict("a " + status + " trigger can no longer be edited");
    market = q.get_text(0);
    kind = q.get_text(1);
    direction = parse_direction(q.get_text(2)).value_or(Direction::Long);
  }

  std::optional<std::string> note;
  const std::int64_t now = clock_();
  Transaction tx(db_);
  if (trigger_price) {
    note = check_trigger_price(market, kind, direction, *trigger_price);
    db_.prepare("UPDATE triggers SET trigger_price = ?1, updated_at = ?2 WHERE id = ?3")
        .bind_dec(1, *trigger_price)
        .bind_int(2, now)
        .bind_int(3, id)
        .exec();
  }
  if (set_size) {
    if (size && !size->is_positive())
      throw ApiError::bad_request("size must be greater than 0 or null");
    db_.prepare("UPDATE triggers SET size = ?1, updated_at = ?2 WHERE id = ?3")
        .bind_opt_dec(1, size)
        .bind_int(2, now)
        .bind_int(3, id)
        .exec();
  }
  if (executor_->supported()) executor_->arm(id);  // re-arm with the new parameters
  tx.commit();

  json out = {{"execution", execution_block()}, {"trigger", trigger_json(id)}};
  if (note) out["price_check_note"] = *note;
  return out;
}

json RiskService::cancel_trigger(std::string_view address, std::int64_t id) {
  {
    auto q = db_.prepare("SELECT status FROM triggers WHERE id = ?1 AND trader = ?2");
    q.bind_int(1, id).bind_text(2, address);
    if (!q.step()) throw ApiError::not_found("trigger not found");
    const std::string status = q.get_text(0);
    if (status != "not_armed" && status != "armed")
      throw ApiError::conflict("trigger is already " + status);
  }
  Transaction tx(db_);
  if (executor_->supported()) executor_->cancel(id);
  db_.prepare("UPDATE triggers SET status = 'cancelled', updated_at = ?1 WHERE id = ?2")
      .bind_int(1, clock_())
      .bind_int(2, id)
      .exec();
  tx.commit();
  return {{"execution", execution_block()}, {"trigger", trigger_json(id)}};
}

}  // namespace leverink
