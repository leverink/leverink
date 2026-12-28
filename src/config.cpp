#include "leverink/config.hpp"

#include <cstdlib>
#include <fstream>
#include <stdexcept>

#include "leverink/core/types.hpp"

namespace leverink {
namespace {

using nlohmann::json;

Decimal dec_field(const json& j, const char* key, const std::string& where) {
  if (!j.contains(key) || !j.at(key).is_string())
    throw std::runtime_error("config: " + where + "." + key + " must be a decimal string");
  const auto d = Decimal::parse(j.at(key).get<std::string>());
  if (!d) throw std::runtime_error("config: " + where + "." + key + " is not a valid decimal");
  return *d;
}

std::string str_field(const json& j, const char* key, const std::string& where) {
  if (!j.contains(key) || !j.at(key).is_string() || j.at(key).get<std::string>().empty())
    throw std::runtime_error("config: " + where + "." + key + " must be a non-empty string");
  return j.at(key).get<std::string>();
}

}  // namespace

const MarketSpec* Config::find_market(std::string_view symbol) const {
  for (const auto& m : markets)
    if (m.symbol == symbol) return &m;
  return nullptr;
}

bool Config::has_example_specs() const {
  for (const auto& m : markets)
    if (m.spec_source.rfind("EXAMPLE", 0) == 0) return true;
  return false;
}

Config parse_config(const json& j) {
  Config c;
  if (!j.is_object()) throw std::runtime_error("config: root must be an object");

  if (const auto s = j.find("server"); s != j.end()) {
    c.host = s->value("host", c.host);
    c.port = s->value("port", c.port);
    c.public_base_url = s->value("public_base_url", c.public_base_url);
    c.cors_allowed_origins = s->value("cors_allowed_origins", c.cors_allowed_origins);
    c.web_root = s->value("web_root", c.web_root);
    c.market_data_origins = s->value("market_data_origins", c.market_data_origins);
  }
  while (!c.public_base_url.empty() && c.public_base_url.back() == '/')
    c.public_base_url.pop_back();
  if (c.port <= 0 || c.port > 65535) throw std::runtime_error("config: server.port out of range");

  if (const auto d = j.find("database"); d != j.end())
    c.database_path = d->value("path", c.database_path);

  if (const auto a = j.find("auth"); a != j.end()) {
    c.auth_domain = a->value("domain", c.auth_domain);
    c.challenge_ttl_ms = a->value("challenge_ttl_seconds", c.challenge_ttl_ms / 1000) * 1000;
    c.session_ttl_ms = a->value("session_ttl_seconds", c.session_ttl_ms / 1000) * 1000;
  }
  if (c.challenge_ttl_ms <= 0 || c.session_ttl_ms <= 0)
    throw std::runtime_error("config: auth TTLs must be positive");

  if (const auto r = j.find("risk"); r != j.end()) {
    c.ticker_stale_after_ms =
        r->value("ticker_stale_after_seconds", c.ticker_stale_after_ms / 1000) * 1000;
    if (const auto t = r->find("alert_thresholds"); t != r->end()) {
      c.risk.liquidation_distance_pct = dec_field(*t, "liquidation_distance_pct", "risk");
      c.risk.margin_utilization_pct = dec_field(*t, "margin_utilization_pct", "risk");
      c.risk.unrealized_loss_pct = dec_field(*t, "unrealized_loss_pct", "risk");
      c.risk.effective_leverage = dec_field(*t, "effective_leverage", "risk");
    }
  }

  if (const auto ms = j.find("markets"); ms != j.end()) {
    if (!ms->is_array()) throw std::runtime_error("config: markets must be an array");
    for (const auto& m : *ms) {
      MarketSpec spec;
      spec.symbol = str_field(m, "symbol", "markets[]");
      const std::string where = "markets[" + spec.symbol + "]";
      if (!is_valid_market_symbol(spec.symbol))
        throw std::runtime_error("config: invalid market symbol " + spec.symbol);
      if (c.find_market(spec.symbol))
        throw std::runtime_error("config: duplicate market " + spec.symbol);
      spec.base = str_field(m, "base", where);
      spec.quote = str_field(m, "quote", where);
      spec.max_leverage = dec_field(m, "max_leverage", where);
      spec.maintenance_margin_rate = dec_field(m, "maintenance_margin_rate", where);
      spec.taker_fee_rate = dec_field(m, "taker_fee_rate", where);
      spec.maker_fee_rate = dec_field(m, "maker_fee_rate", where);
      spec.spec_source = str_field(m, "spec_source", where);

      const Decimal one = Decimal::from_int(1);
      if (spec.max_leverage < one)
        throw std::runtime_error("config: " + where + ".max_leverage must be >= 1");
      if (!spec.maintenance_margin_rate.is_positive() || spec.maintenance_margin_rate >= one)
        throw std::runtime_error("config: " + where + ".maintenance_margin_rate must be in (0,1)");
      // The maintenance requirement must sit below the initial requirement at
      // max leverage, otherwise a max-leverage position is liquidatable at entry.
      if (spec.maintenance_margin_rate >= one / spec.max_leverage)
        throw std::runtime_error("config: " + where +
                                 ".maintenance_margin_rate must be below 1/max_leverage");
      if (spec.taker_fee_rate.is_negative() || spec.taker_fee_rate >= one)
        throw std::runtime_error("config: " + where + ".taker_fee_rate must be in [0,1)");
      if (spec.maker_fee_rate.abs() >= one)
        throw std::runtime_error("config: " + where + ".maker_fee_rate out of range");
      c.markets.push_back(std::move(spec));
    }
  }
  return c;
}

Config load_config(const std::string& path) {
  std::ifstream in(path);
  if (!in) throw std::runtime_error("config: cannot open " + path);
  json j;
  try {
    j = json::parse(in, nullptr, true, /*ignore_comments=*/true);
  } catch (const json::exception& e) {
    throw std::runtime_error(std::string("config: invalid JSON: ") + e.what());
  }
  Config c = parse_config(j);
  // Environment overrides, for container platforms that inject settings.
  if (const char* port = std::getenv("PORT")) {
    const std::string p = port;
    if (p.empty() || p.size() > 5 || p.find_first_not_of("0123456789") != std::string::npos ||
        std::stoi(p) <= 0 || std::stoi(p) > 65535)
      throw std::runtime_error("PORT must be a number between 1 and 65535");
    c.port = std::stoi(p);
    c.host = "0.0.0.0";  // a platform-assigned port implies external traffic
  }
  if (const char* host = std::getenv("LEVERINK_HOST")) c.host = host;
  if (const char* db = std::getenv("LEVERINK_DATABASE_PATH")) c.database_path = db;
  if (const char* web = std::getenv("LEVERINK_WEB_ROOT")) c.web_root = web;
  while (c.web_root.size() > 1 && c.web_root.back() == '/') c.web_root.pop_back();
  if (const char* key = std::getenv("LEVERINK_INGEST_KEY")) c.ingest_key = key;
  if (const char* file = std::getenv("LEVERINK_SESSION_SECRET_FILE")) {
    std::ifstream secret_in(file);
    if (!secret_in) throw std::runtime_error(std::string("cannot read session secret file ") + file);
    std::getline(secret_in, c.session_secret);
  }
  if (const char* secret = std::getenv("LEVERINK_SESSION_SECRET")) c.session_secret = secret;
  if (!c.session_secret.empty() && c.session_secret.size() < 32)
    throw std::runtime_error("the session secret must be at least 32 characters");
  for (const auto& origin : c.market_data_origins)
    if (origin.find_first_of(" ;,'\"") != std::string::npos ||
        (origin.rfind("https://", 0) != 0 && origin.rfind("wss://", 0) != 0))
      throw std::runtime_error("config: invalid market_data_origins entry: " + origin);
  if (!c.ingest_key.empty() && c.ingest_key.size() < 32)
    throw std::runtime_error("LEVERINK_INGEST_KEY must be at least 32 characters");
  return c;
}

}  // namespace leverink
