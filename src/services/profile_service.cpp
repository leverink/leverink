#include "leverink/services/profile_service.hpp"

namespace leverink {
namespace {

using nlohmann::json;

std::string require_address(std::string_view address) {
  auto a = normalize_address(address);
  if (!a) throw ApiError::bad_request("invalid address");
  return *a;
}

void validate_username(const std::string& name) {
  if (name.size() < 3 || name.size() > 20)
    throw ApiError::bad_request("username must be 3-20 characters");
  for (char c : name)
    if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_'))
      throw ApiError::bad_request("username may contain only letters, digits and underscores");
  // Usernames must not be confusable with wallet addresses.
  if (name[0] == '0' && (name[1] == 'x' || name[1] == 'X'))
    throw ApiError::bad_request("username cannot start with 0x");
}

void validate_avatar_url(const std::string& url) {
  if (url.size() > 512 || url.rfind("https://", 0) != 0 || url.size() <= 8)
    throw ApiError::bad_request("avatar_url must be an https:// URL of at most 512 characters");
  for (unsigned char c : url)
    if (c <= 0x20 || c == '"' || c == '<' || c == '>' || c == '\\' || c >= 0x7f)
      throw ApiError::bad_request("avatar_url contains invalid characters");
}

struct Badge {
  const char* id;
  const char* name;
  const char* description;
};

json badge(const Badge& b) {
  return {{"id", b.id}, {"name", b.name}, {"description", b.description}, {"verified", true}};
}

// Badges are awarded purely from verified statistics.
json achievements(const TraderStats& s, std::int64_t distinct_markets) {
  json out = json::array();
  if (s.trades >= 1) out.push_back(badge({"first_trade", "First Trade", "Executed a first trade"}));
  if (s.trades >= 100) out.push_back(badge({"trades_100", "Centurion", "Executed 100 trades"}));
  if (s.trades >= 1000) out.push_back(badge({"trades_1000", "Veteran", "Executed 1,000 trades"}));
  if (s.volume >= Decimal::from_int(100'000))
    out.push_back(badge({"volume_100k", "100K Club", "Traded 100,000 in notional volume"}));
  if (s.volume >= Decimal::from_int(1'000'000))
    out.push_back(badge({"volume_1m", "1M Club", "Traded 1,000,000 in notional volume"}));
  if (s.volume >= Decimal::from_int(10'000'000))
    out.push_back(badge({"volume_10m", "10M Club", "Traded 10,000,000 in notional volume"}));
  if (distinct_markets >= 3)
    out.push_back(badge({"multi_market", "Explorer", "Traded three or more markets"}));
  return out;
}

}  // namespace

ProfileService::ProfileService(Database& db, const Config& cfg, LeaderboardService& leaderboard,
                               IngestService& ingest, Clock clock)
    : db_(db), cfg_(cfg), leaderboard_(leaderboard), ingest_(ingest), clock_(std::move(clock)) {}

void ProfileService::require_visible(const std::string& address,
                                     const std::optional<std::string>& viewer) {
  if (viewer && *viewer == address) return;
  auto q = db_.prepare("SELECT is_public FROM profiles WHERE address = ?1");
  q.bind_text(1, address);
  if (q.step() && q.get_int(0) == 0) throw ApiError::not_found("profile not found");
}

json ProfileService::build(const std::string& address) {
  json username = nullptr, avatar = nullptr;
  bool is_public = true;
  {
    auto q = db_.prepare("SELECT username, avatar_url, is_public FROM profiles WHERE address = ?1");
    q.bind_text(1, address);
    if (q.step()) {
      if (!q.is_null(0)) username = q.get_text(0);
      if (!q.is_null(1)) avatar = q.get_text(1);
      is_public = q.get_int(2) != 0;
    }
  }

  const TraderStats stats = leaderboard_.stats_for(address);

  json markets = json::array();
  {
    auto q = db_.prepare("SELECT market, SUM(notional), COUNT(*) FROM fills WHERE trader = ?1 "
                         "GROUP BY market ORDER BY SUM(notional) DESC, market ASC LIMIT 5");
    q.bind_text(1, address);
    while (q.step())
      markets.push_back({{"market", q.get_text(0)},
                         {"volume", q.get_dec(1).str()},
                         {"trades", q.get_int(2)}});
  }

  std::int64_t distinct_markets = 0;
  json first_trade = nullptr, last_trade = nullptr;
  {
    auto q = db_.prepare("SELECT COUNT(DISTINCT market), MIN(executed_at), MAX(executed_at) "
                         "FROM fills WHERE trader = ?1");
    q.bind_text(1, address);
    q.step();
    distinct_markets = q.get_int(0);
    if (!q.is_null(1)) first_trade = q.get_int(1);
    if (!q.is_null(2)) last_trade = q.get_int(2);
  }

  return {{"address", address},
          {"profile_url", cfg_.public_base_url + "/trader/" + address},
          {"is_public", is_public},
          {"self_reported",
           {{"username", username},
            {"avatar_url", avatar},
            {"note", "Chosen by the account owner; not verified by LEVERINK."}}},
          {"verified",
           {{"stats", stats.to_json()},
            {"favorite_markets", markets},
            {"favorite_markets_basis", "most traded by verified volume"},
            {"achievements", achievements(stats, distinct_markets)},
            {"first_trade_at", first_trade},
            {"last_trade_at", last_trade},
            {"data_status", ingest_.data_status()}}}};
}

json ProfileService::own_profile(std::string_view address) { return build(require_address(address)); }

json ProfileService::public_profile(std::string_view address_in,
                                    const std::optional<std::string>& viewer) {
  const std::string address = require_address(address_in);
  require_visible(address, viewer);
  return build(address);
}

json ProfileService::update(std::string_view address_in, const json& patch) {
  const std::string address = require_address(address_in);
  if (!patch.is_object() || patch.empty())
    throw ApiError::bad_request("body must be a non-empty JSON object");
  for (const auto& [key, value] : patch.items())
    if (key != "username" && key != "avatar_url" && key != "is_public")
      throw ApiError::bad_request("unknown field: " + key);

  const std::int64_t now = clock_();
  Transaction tx(db_);
  db_.prepare("INSERT OR IGNORE INTO profiles (address, created_at, updated_at) "
              "VALUES (?1, ?2, ?2)")
      .bind_text(1, address)
      .bind_int(2, now)
      .exec();

  if (const auto it = patch.find("username"); it != patch.end()) {
    if (it->is_null()) {
      db_.prepare("UPDATE profiles SET username = NULL WHERE address = ?1")
          .bind_text(1, address)
          .exec();
    } else {
      if (!it->is_string()) throw ApiError::bad_request("username must be a string or null");
      const std::string name = it->get<std::string>();
      validate_username(name);
      auto taken = db_.prepare("SELECT 1 FROM profiles WHERE username = ?1 AND address <> ?2");
      taken.bind_text(1, name).bind_text(2, address);
      if (taken.step()) throw ApiError::conflict("username is already taken");
      db_.prepare("UPDATE profiles SET username = ?1 WHERE address = ?2")
          .bind_text(1, name)
          .bind_text(2, address)
          .exec();
    }
  }
  if (const auto it = patch.find("avatar_url"); it != patch.end()) {
    if (it->is_null()) {
      db_.prepare("UPDATE profiles SET avatar_url = NULL WHERE address = ?1")
          .bind_text(1, address)
          .exec();
    } else {
      if (!it->is_string()) throw ApiError::bad_request("avatar_url must be a string or null");
      const std::string url = it->get<std::string>();
      validate_avatar_url(url);
      db_.prepare("UPDATE profiles SET avatar_url = ?1 WHERE address = ?2")
          .bind_text(1, url)
          .bind_text(2, address)
          .exec();
    }
  }
  if (const auto it = patch.find("is_public"); it != patch.end()) {
    if (!it->is_boolean()) throw ApiError::bad_request("is_public must be a boolean");
    db_.prepare("UPDATE profiles SET is_public = ?1 WHERE address = ?2")
        .bind_int(1, it->get<bool>() ? 1 : 0)
        .bind_text(2, address)
        .exec();
  }
  db_.prepare("UPDATE profiles SET updated_at = ?1 WHERE address = ?2")
      .bind_int(1, now)
      .bind_text(2, address)
      .exec();
  tx.commit();
  return build(address);
}

json ProfileService::trades(std::string_view address_in, const std::optional<std::string>& viewer,
                            int page, int page_size) {
  const std::string address = require_address(address_in);
  require_visible(address, viewer);
  if (page < 1) throw ApiError::bad_request("page must be >= 1");
  if (page_size < 1 || page_size > 100)
    throw ApiError::bad_request("page_size must be between 1 and 100");

  std::int64_t total = 0;
  {
    auto q = db_.prepare("SELECT COUNT(*) FROM fills WHERE trader = ?1");
    q.bind_text(1, address);
    q.step();
    total = q.get_int(0);
  }

  json rows = json::array();
  auto q = db_.prepare("SELECT venue_fill_id, market, side, price, size, notional, fee, "
                       "realized_pnl, is_close, executed_at, source FROM fills WHERE trader = ?1 "
                       "ORDER BY executed_at DESC, id DESC LIMIT ?2 OFFSET ?3");
  q.bind_text(1, address)
      .bind_int(2, page_size)
      .bind_int(3, static_cast<std::int64_t>(page - 1) * page_size);
  while (q.step()) {
    rows.push_back({{"fill_id", q.get_text(0)},
                    {"market", q.get_text(1)},
                    {"side", q.get_text(2)},
                    {"price", q.get_dec(3).str()},
                    {"size", q.get_dec(4).str()},
                    {"notional", q.get_dec(5).str()},
                    {"fee", q.get_dec(6).str()},
                    {"realized_pnl", q.get_dec(7).str()},
                    {"is_close", q.get_int(8) != 0},
                    {"executed_at", q.get_int(9)},
                    {"source", q.get_text(10)}});
  }
  return {{"address", address},
          {"page", page},
          {"page_size", page_size},
          {"total", total},
          {"total_pages", (total + page_size - 1) / page_size},
          {"data_status", ingest_.data_status()},
          {"rows", rows}};
}

}  // namespace leverink
