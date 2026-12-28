#include "leverink/http/api_server.hpp"

#include <algorithm>
#include <cctype>
#include <chrono>
#include <fstream>
#include <functional>
#include <iostream>
#include <iterator>
#include <mutex>
#include <unordered_map>

#include <httplib.h>

#include "leverink/crypto/crypto.hpp"
#include "leverink/risk/calculators.hpp"

namespace leverink {
namespace {

using nlohmann::json;
using httplib::Request;
using httplib::Response;

constexpr std::size_t kMaxBodyBytes = 8 * 1024 * 1024;
constexpr std::size_t kMaxBatch = 5000;

// ------------------------------------------------------------ rate limiting
// In-memory token bucket per client address. Good for a single instance; put
// a shared limiter at the edge when running more than one.
class RateLimiter {
 public:
  RateLimiter(double capacity, double refill_per_second)
      : capacity_(capacity), refill_(refill_per_second) {}

  bool allow(const std::string& key) {
    const auto now = std::chrono::steady_clock::now();
    std::lock_guard<std::mutex> guard(mutex_);
    if (buckets_.size() > 50'000) buckets_.clear();
    auto [it, inserted] = buckets_.try_emplace(key, Bucket{capacity_, now});
    Bucket& b = it->second;
    const double elapsed = std::chrono::duration<double>(now - b.updated).count();
    b.tokens = std::min(capacity_, b.tokens + elapsed * refill_);
    b.updated = now;
    if (b.tokens < 1.0) return false;
    b.tokens -= 1.0;
    return true;
  }

 private:
  struct Bucket {
    double tokens;
    std::chrono::steady_clock::time_point updated;
  };
  double capacity_;
  double refill_;
  std::mutex mutex_;
  std::unordered_map<std::string, Bucket> buckets_;
};

// ------------------------------------------------------------- JSON helpers
json parse_body(const Request& req) {
  json j = json::parse(req.body, nullptr, /*allow_exceptions=*/false);
  if (j.is_discarded() || !j.is_object())
    throw ApiError::bad_request("request body must be a JSON object");
  return j;
}

std::string req_str(const json& j, const char* key) {
  const auto it = j.find(key);
  if (it == j.end() || !it->is_string())
    throw ApiError::bad_request(std::string(key) + " is required and must be a string");
  return it->get<std::string>();
}

// Decimals travel as strings ("0.0005"); whole numbers may be JSON integers.
// JSON floats are rejected so no value passes through binary floating point.
Decimal to_decimal(const json& v, const char* key) {
  if (v.is_string()) {
    if (const auto d = Decimal::parse(v.get<std::string>())) return *d;
    throw ApiError::bad_request(std::string(key) +
                                " is not a valid decimal (max 8 decimal places)");
  }
  if (v.is_number_integer()) return Decimal::from_int(v.get<std::int64_t>());
  throw ApiError::bad_request(std::string(key) + " must be a decimal string, e.g. \"1.25\"");
}

Decimal req_dec(const json& j, const char* key) {
  const auto it = j.find(key);
  if (it == j.end() || it->is_null()) throw ApiError::bad_request(std::string(key) + " is required");
  return to_decimal(*it, key);
}

std::optional<Decimal> opt_dec(const json& j, const char* key) {
  const auto it = j.find(key);
  if (it == j.end() || it->is_null()) return std::nullopt;
  return to_decimal(*it, key);
}

bool opt_bool(const json& j, const char* key, bool fallback) {
  const auto it = j.find(key);
  if (it == j.end()) return fallback;
  if (!it->is_boolean()) throw ApiError::bad_request(std::string(key) + " must be a boolean");
  return it->get<bool>();
}

std::int64_t req_int(const json& j, const char* key) {
  const auto it = j.find(key);
  if (it == j.end() || !it->is_number_integer())
    throw ApiError::bad_request(std::string(key) + " is required and must be an integer");
  return it->get<std::int64_t>();
}

Direction req_direction(const json& j, const char* key = "direction") {
  const auto d = parse_direction(req_str(j, key));
  if (!d) throw ApiError::bad_request(std::string(key) + " must be \"long\" or \"short\"");
  return *d;
}

const json& req_array(const json& j, const char* key) {
  const auto it = j.find(key);
  if (it == j.end() || !it->is_array())
    throw ApiError::bad_request(std::string(key) + " is required and must be an array");
  if (it->size() > kMaxBatch)
    throw ApiError::bad_request(std::string(key) + " is limited to " +
                                std::to_string(kMaxBatch) + " items per request");
  return *it;
}

int query_int(const Request& req, const char* name, int fallback) {
  if (!req.has_param(name)) return fallback;
  const std::string v = req.get_param_value(name);
  if (v.empty() || v.size() > 9 || !std::all_of(v.begin(), v.end(), [](unsigned char c) { return std::isdigit(c) != 0; }))
    throw ApiError::bad_request(std::string(name) + " must be a non-negative integer");
  return std::stoi(v);
}

std::string bearer_token(const Request& req) {
  const std::string h = req.get_header_value("Authorization");
  static const std::string prefix = "Bearer ";
  if (h.compare(0, prefix.size(), prefix) != 0) return {};
  return h.substr(prefix.size());
}

void write_error(Response& res, int status, const std::string& code, const std::string& message) {
  res.status = status;
  res.set_content(json{{"error", {{"code", code}, {"message", message}}}}.dump(),
                  "application/json");
}

enum class Access { Public, User, Internal };

struct Ctx {
  std::optional<std::string> user;   // authenticated wallet address, if any
  int status = 200;
};

using Handler = std::function<json(const Request&, Ctx&)>;

}  // namespace

// ----------------------------------------------------------------- the server
struct ApiServer::Impl {
  explicit Impl(Services services) : s(services) {}

  Services s;
  httplib::Server server;
  RateLimiter general_limiter{120.0, 4.0};   // burst 120, 4 req/s sustained
  RateLimiter auth_limiter{10.0, 0.2};       // burst 10, 1 req / 5 s sustained
  std::string index_html;                    // web client entry page, if configured

  static bool is_api_path(const std::string& path) {
    return path.rfind("/v1/", 0) == 0 || path.rfind("/internal/", 0) == 0 || path == "/healthz";
  }

  void apply_headers(const Request& req, Response& res) const {
    res.set_header("Cache-Control", "no-store");
    const std::string origin = req.get_header_value("Origin");
    const auto& allowed = s.cfg.cors_allowed_origins;
    if (!origin.empty() && std::find(allowed.begin(), allowed.end(), origin) != allowed.end()) {
      res.set_header("Access-Control-Allow-Origin", origin);
      res.set_header("Vary", "Origin");
      res.set_header("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.set_header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      res.set_header("Access-Control-Max-Age", "600");
    }
  }

  void dispatch(const Request& req, Response& res, Access access, bool auth_route,
                const Handler& handler) {
    apply_headers(req, res);
    try {
      if (access == Access::Internal) {
        // Internal API: shared secret, compared in constant time.
        if (s.cfg.ingest_key.empty())
          throw ApiError::unavailable("ingest API is disabled (LEVERINK_INGEST_KEY not set)");
        if (!crypto::constant_time_equal(bearer_token(req), s.cfg.ingest_key))
          throw ApiError::unauthorized("invalid ingest key");
      } else {
        RateLimiter& limiter = auth_route ? auth_limiter : general_limiter;
        if (!limiter.allow(req.remote_addr))
          throw ApiError(429, "rate_limited", "too many requests; slow down");
      }

      const auto db_guard = s.db.lock();
      Ctx ctx;
      if (access != Access::Internal) {
        const std::string token = bearer_token(req);
        if (!token.empty()) ctx.user = s.auth.authenticate(token);
        if (access == Access::User && !ctx.user)
          throw ApiError::unauthorized("sign in with your wallet to use this endpoint");
      }

      const json out = handler(req, ctx);
      res.status = ctx.status;
      res.set_content(out.dump(), "application/json");
    } catch (const ApiError& e) {
      write_error(res, e.status(), e.code(), e.what());
    } catch (const std::overflow_error&) {
      write_error(res, 400, "numeric_range", "a value is outside the supported numeric range");
    } catch (const std::domain_error&) {
      write_error(res, 400, "numeric_range", "calculation is undefined for these inputs");
    } catch (const std::exception& e) {
      std::cerr << "[error] " << req.method << ' ' << req.path << ": " << e.what() << '\n';
      write_error(res, 500, "internal", "internal server error");
    }
  }

  void route(const char* method, const std::string& pattern, Access access, Handler handler,
             bool auth_route = false) {
    auto fn = [this, access, auth_route, handler = std::move(handler)](const Request& req,
                                                                       Response& res) {
      dispatch(req, res, access, auth_route, handler);
    };
    const std::string m = method;
    if (m == "GET") server.Get(pattern, fn);
    else if (m == "POST") server.Post(pattern, fn);
    else if (m == "PUT") server.Put(pattern, fn);
    else if (m == "PATCH") server.Patch(pattern, fn);
    else if (m == "DELETE") server.Delete(pattern, fn);
  }

  void register_routes();
  void register_public();
  void register_account();
  void register_risk();
  void register_internal();
};

void ApiServer::Impl::register_routes() {
  server.set_payload_max_length(kMaxBodyBytes);
  server.set_read_timeout(10, 0);
  server.set_write_timeout(10, 0);

  std::string connect_src = "connect-src 'self'";
  for (const auto& origin : s.cfg.market_data_origins) connect_src += " " + origin;

  server.set_default_headers({
      {"X-Content-Type-Options", "nosniff"},
      {"Referrer-Policy", "strict-origin-when-cross-origin"},
      {"Content-Security-Policy",
       "default-src 'self'; img-src 'self' https: data:; "
       "style-src 'self' 'unsafe-inline'; font-src 'self'; " + connect_src +
           "; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"},
  });

  // Optional web client: static files, plus index.html for client-side routes
  // such as /leaderboard or /trader/0x...
  if (!s.cfg.web_root.empty()) {
    std::ifstream in(s.cfg.web_root + "/index.html", std::ios::binary);
    if (!in) throw std::runtime_error("web_root has no index.html: " + s.cfg.web_root);
    index_html.assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
    if (!server.set_mount_point("/", s.cfg.web_root))
      throw std::runtime_error("web_root is not a directory: " + s.cfg.web_root);
  }

  server.Options(R"(.*)", [this](const Request& req, Response& res) {
    apply_headers(req, res);
    res.status = 204;
  });
  server.set_error_handler([this](const Request& req, Response& res) {
    if (!res.body.empty()) return;  // already a JSON error from dispatch()
    if (!index_html.empty() && req.method == "GET" && res.status == 404 &&
        !is_api_path(req.path)) {
      res.status = 200;
      res.set_content(index_html, "text/html; charset=utf-8");
      return;
    }
    apply_headers(req, res);
    const int status = res.status > 0 ? res.status : 404;
    write_error(res, status, status == 404 ? "not_found" : "error",
                status == 404 ? "no such endpoint" : "request failed");
  });

  register_public();
  register_account();
  register_risk();
  register_internal();
}

// ------------------------------------------------------------ public routes
void ApiServer::Impl::register_public() {
  const std::string kAddress = R"((0x[0-9a-fA-F]{40}))";
  const std::string kMarket = R"(([A-Z0-9-]{3,24}))";

  route("GET", "/healthz", Access::Public, [this](const Request&, Ctx&) {
    return json{{"status", "ok"}, {"data_status", s.ingest.data_status()}};
  });

  route("GET", "/v1/markets", Access::Public,
        [this](const Request&, Ctx&) { return json{{"markets", s.markets.list_json()}}; });

  route("GET", "/v1/markets/" + kMarket, Access::Public, [this](const Request& req, Ctx&) {
    return s.markets.market_json(s.markets.require_market(req.matches[1].str()));
  });

  route("GET", "/v1/leaderboard", Access::Public, [this](const Request& req, Ctx&) {
    LeaderboardQuery q;
    if (req.has_param("period")) {
      const auto p = parse_period(req.get_param_value("period"));
      if (!p) throw ApiError::bad_request("period must be weekly, monthly or all");
      q.period = *p;
    }
    if (req.has_param("sort")) {
      const auto sort = parse_sort(req.get_param_value("sort"));
      if (!sort) throw ApiError::bad_request("sort must be pnl, volume, roi, trades or win_rate");
      q.sort = *sort;
    }
    q.market = req.get_param_value("market");
    q.min_trades = query_int(req, "min_trades", 1);
    q.page = query_int(req, "page", 1);
    q.page_size = query_int(req, "page_size", 25);
    return s.leaderboard.query(q);
  });

  route("GET", "/v1/traders/" + kAddress, Access::Public, [this](const Request& req, Ctx& ctx) {
    return s.profiles.public_profile(req.matches[1].str(), ctx.user);
  });

  route("GET", "/v1/traders/" + kAddress + "/trades", Access::Public,
        [this](const Request& req, Ctx& ctx) {
          return s.profiles.trades(req.matches[1].str(), ctx.user, query_int(req, "page", 1),
                                   query_int(req, "page_size", 25));
        });

  // ---- wallet sign-in
  route("POST", "/v1/auth/challenge", Access::Public,
        [this](const Request& req, Ctx&) {
          const json body = parse_body(req);
          const Challenge c = s.auth.create_challenge(req_str(body, "address"));
          json out = {{"message", c.message}, {"expires_at", c.expires_at}};
          if (!c.ticket.empty()) out["ticket"] = c.ticket;
          return out;
        },
        /*auth_route=*/true);

  route("POST", "/v1/auth/verify", Access::Public,
        [this](const Request& req, Ctx&) {
          const json body = parse_body(req);
          const Session session =
              s.auth.verify(req_str(body, "address"), req_str(body, "signature"),
                            body.value("message", std::string()),
                            body.value("ticket", std::string()));
          return json{{"token", session.token},
                      {"address", session.address},
                      {"expires_at", session.expires_at}};
        },
        /*auth_route=*/true);

  route("POST", "/v1/auth/logout", Access::User, [this](const Request& req, Ctx&) {
    s.auth.logout(bearer_token(req));
    return json{{"ok", true}};
  });
}

// ----------------------------------------------------------- account routes
void ApiServer::Impl::register_account() {
  // Watchlist symbols may be any listed market, not only configured ones.
  const std::string kMarket = R"(([A-Za-z0-9-]{3,24}))";

  route("GET", "/v1/me/profile", Access::User,
        [this](const Request&, Ctx& ctx) { return s.profiles.own_profile(*ctx.user); });

  route("PATCH", "/v1/me/profile", Access::User, [this](const Request& req, Ctx& ctx) {
    return s.profiles.update(*ctx.user, parse_body(req));
  });

  // ---- watchlist
  route("GET", "/v1/watchlist", Access::User,
        [this](const Request&, Ctx& ctx) { return s.watchlist.view(*ctx.user); });

  route("PUT", "/v1/watchlist/" + kMarket, Access::User, [this](const Request& req, Ctx& ctx) {
    s.watchlist.add(*ctx.user, req.matches[1].str());
    return s.watchlist.view(*ctx.user);
  });

  route("DELETE", "/v1/watchlist/" + kMarket, Access::User,
        [this](const Request& req, Ctx& ctx) {
          s.watchlist.remove(*ctx.user, req.matches[1].str());
          return s.watchlist.view(*ctx.user);
        });

  route("POST", "/v1/watchlist/recent/" + kMarket, Access::User,
        [this](const Request& req, Ctx& ctx) {
          s.watchlist.record_view(*ctx.user, req.matches[1].str());
          return s.watchlist.view(*ctx.user);
        });

  // ---- referrals
  route("GET", "/v1/referrals/me", Access::User,
        [this](const Request&, Ctx& ctx) { return s.referrals.summary(*ctx.user); });

  route("POST", "/v1/referrals/bind", Access::User, [this](const Request& req, Ctx& ctx) {
    s.referrals.bind(*ctx.user, req_str(parse_body(req), "code"));
    return s.referrals.summary(*ctx.user);
  });

  route("GET", "/v1/referrals/history", Access::User, [this](const Request& req, Ctx& ctx) {
    return s.referrals.history(*ctx.user, query_int(req, "page", 1),
                               query_int(req, "page_size", 25));
  });
}

// -------------------------------------------------------------- risk routes
void ApiServer::Impl::register_risk() {
  // Calculators are stateless and public: no account data is involved.
  route("POST", "/v1/risk/calc/liquidation", Access::Public, [this](const Request& req, Ctx&) {
    const json body = parse_body(req);
    const MarketSpec& spec = s.markets.require_market(req_str(body, "market"));
    risk::LiquidationInput in;
    in.direction = req_direction(body);
    in.entry_price = req_dec(body, "entry_price");
    in.size = req_dec(body, "size");
    in.leverage = opt_dec(body, "leverage");
    in.margin = opt_dec(body, "margin");
    return risk::estimate_envelope(
        spec, risk::to_json(risk::estimate_liquidation(spec, in)),
        {"Isolated margin, linear perpetual.",
         "Funding payments and liquidation fees are not included.",
         "The venue's actual liquidation price may differ."});
  });

  route("POST", "/v1/risk/calc/position-size", Access::Public,
        [this](const Request& req, Ctx&) {
          const json body = parse_body(req);
          const MarketSpec& spec = s.markets.require_market(req_str(body, "market"));
          risk::PositionSizeInput in;
          in.equity = req_dec(body, "equity");
          in.risk_pct = req_dec(body, "risk_pct");
          in.entry_price = req_dec(body, "entry_price");
          in.stop_price = req_dec(body, "stop_price");
          return risk::estimate_envelope(
              spec, risk::to_json(risk::suggest_position_size(spec, in)),
              {"Loss at the stop assumes the stop fills exactly at stop_price.",
               "Trading fees, funding and slippage are not included.",
               "This is a sizing aid, not a recommendation to trade."});
        });

  route("POST", "/v1/risk/calc/margin", Access::Public, [this](const Request& req, Ctx&) {
    const json body = parse_body(req);
    const MarketSpec& spec = s.markets.require_market(req_str(body, "market"));
    risk::MarginInput in;
    in.entry_price = req_dec(body, "entry_price");
    in.size = req_dec(body, "size");
    in.leverage = req_dec(body, "leverage");
    in.equity = req_dec(body, "equity");
    return risk::estimate_envelope(
        spec, risk::to_json(risk::compute_margin(spec, in)),
        {"Initial margin = notional / leverage.",
         "Maintenance margin uses a single (non-tiered) maintenance rate.",
         "Other open positions and unrealized PnL are not included."});
  });

  route("POST", "/v1/risk/calc/pnl", Access::Public, [this](const Request& req, Ctx&) {
    const json body = parse_body(req);
    const MarketSpec& spec = s.markets.require_market(req_str(body, "market"));
    risk::PnlInput in;
    in.direction = req_direction(body);
    in.entry_price = req_dec(body, "entry_price");
    in.exit_price = req_dec(body, "exit_price");
    in.size = req_dec(body, "size");
    in.leverage = req_dec(body, "leverage");
    in.entry_is_maker = opt_bool(body, "entry_is_maker", false);
    in.exit_is_maker = opt_bool(body, "exit_is_maker", false);
    return risk::estimate_envelope(
        spec, risk::to_json(risk::estimate_pnl(spec, in)),
        {"Fees use the configured maker/taker rates with no volume-tier discounts.",
         "Funding payments and slippage are not included."});
  });

  route("GET", "/v1/risk/alerts", Access::User,
        [this](const Request&, Ctx& ctx) { return s.risk.alerts(*ctx.user); });

  // ---- stop-loss / take-profit
  route("GET", "/v1/risk/triggers", Access::User,
        [this](const Request&, Ctx& ctx) { return s.risk.list_triggers(*ctx.user); });

  route("POST", "/v1/risk/triggers", Access::User, [this](const Request& req, Ctx& ctx) {
    const json body = parse_body(req);
    TriggerInput in;
    in.market = req_str(body, "market");
    in.kind = req_str(body, "kind");
    in.direction = req_direction(body);
    in.trigger_price = req_dec(body, "trigger_price");
    in.size = opt_dec(body, "size");
    ctx.status = 201;
    return s.risk.create_trigger(*ctx.user, in);
  });

  route("PATCH", R"(/v1/risk/triggers/(\d{1,18}))", Access::User,
        [this](const Request& req, Ctx& ctx) {
          const json body = parse_body(req);
          return s.risk.update_trigger(*ctx.user, std::stoll(req.matches[1].str()),
                                       opt_dec(body, "trigger_price"), body.contains("size"),
                                       opt_dec(body, "size"));
        });

  route("DELETE", R"(/v1/risk/triggers/(\d{1,18}))", Access::User,
        [this](const Request& req, Ctx& ctx) {
          return s.risk.cancel_trigger(*ctx.user, std::stoll(req.matches[1].str()));
        });
}

// ---------------------------------------------------------- internal routes
// Called only by the venue indexer, authenticated with LEVERINK_INGEST_KEY.
// Keep these off the public internet (private network / reverse-proxy rule).
void ApiServer::Impl::register_internal() {
  route("POST", "/internal/v1/fills", Access::Internal, [this](const Request& req, Ctx&) {
    const json body = parse_body(req);
    std::vector<FillInput> fills;
    for (const auto& f : req_array(body, "fills")) {
      if (!f.is_object()) throw ApiError::bad_request("each fill must be an object");
      FillInput in;
      in.venue_fill_id = req_str(f, "venue_fill_id");
      in.trader = req_str(f, "trader");
      in.market = req_str(f, "market");
      in.side = req_str(f, "side");
      in.price = req_dec(f, "price");
      in.size = req_dec(f, "size");
      in.fee = req_dec(f, "fee");
      in.realized_pnl = req_dec(f, "realized_pnl");
      in.is_close = opt_bool(f, "is_close", false);
      in.margin_used = opt_dec(f, "margin_used");
      in.executed_at = req_int(f, "executed_at");
      fills.push_back(std::move(in));
    }
    const IngestResult r = s.ingest.ingest_fills(req_str(body, "source"), fills);
    return json{{"inserted", r.inserted}, {"duplicates", r.duplicates}};
  });

  route("POST", "/internal/v1/tickers", Access::Internal, [this](const Request& req, Ctx&) {
    const json body = parse_body(req);
    const std::string source = req_str(body, "source");
    int updated = 0;
    Transaction tx(s.db);
    for (const auto& t : req_array(body, "tickers")) {
      if (!t.is_object()) throw ApiError::bad_request("each ticker must be an object");
      Ticker in;
      in.market = req_str(t, "market");
      in.mark_price = req_dec(t, "mark_price");
      in.index_price = opt_dec(t, "index_price");
      in.change_24h_pct = opt_dec(t, "change_24h_pct");
      in.funding_rate = opt_dec(t, "funding_rate");
      in.volume_24h = opt_dec(t, "volume_24h");
      in.updated_at = t.contains("updated_at") ? req_int(t, "updated_at") : 0;
      in.source = source;
      s.markets.upsert_ticker(in);
      ++updated;
    }
    tx.commit();
    return json{{"updated", updated}};
  });

  route("POST", "/internal/v1/positions", Access::Internal, [this](const Request& req, Ctx&) {
    const json body = parse_body(req);
    const auto acct = body.find("account");
    if (acct == body.end() || !acct->is_object())
      throw ApiError::bad_request("account is required and must be an object");
    AccountInput account;
    account.equity = req_dec(*acct, "equity");
    account.margin_used = req_dec(*acct, "margin_used");

    std::vector<PositionInput> positions;
    for (const auto& p : req_array(body, "positions")) {
      if (!p.is_object()) throw ApiError::bad_request("each position must be an object");
      PositionInput in;
      in.market = req_str(p, "market");
      in.direction = req_direction(p);
      in.size = req_dec(p, "size");
      in.entry_price = req_dec(p, "entry_price");
      in.margin = req_dec(p, "margin");
      in.liquidation_price = opt_dec(p, "liquidation_price");
      positions.push_back(std::move(in));
    }
    s.ingest.replace_positions(req_str(body, "source"), req_str(body, "trader"), account,
                               positions);
    return json{{"positions", positions.size()}};
  });

  route("POST", "/internal/v1/sync-state", Access::Internal, [this](const Request& req, Ctx&) {
    const json body = parse_body(req);
    s.ingest.set_sync_state(req_str(body, "source"), req_int(body, "synced_through"),
                            opt_bool(body, "backfill_complete", false));
    return s.ingest.data_status();
  });
}

// --------------------------------------------------------------- public API
ApiServer::ApiServer(Services services) : impl_(std::make_unique<Impl>(services)) {
  impl_->register_routes();
}

ApiServer::~ApiServer() = default;

bool ApiServer::listen() { return impl_->server.listen(impl_->s.cfg.host, impl_->s.cfg.port); }

void ApiServer::stop() { impl_->server.stop(); }

}  // namespace leverink
