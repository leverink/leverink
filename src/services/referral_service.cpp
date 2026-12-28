#include "leverink/services/referral_service.hpp"

#include "leverink/crypto/crypto.hpp"

namespace leverink {
namespace {

using nlohmann::json;

constexpr std::size_t kCodeLength = 8;

std::string normalize_code(std::string_view code) {
  std::string out;
  for (char c : code) {
    if (c >= 'a' && c <= 'z') c = static_cast<char>(c - 'a' + 'A');
    out += c;
  }
  if (out.size() != kCodeLength) throw ApiError::bad_request("invalid referral code");
  for (char c : out)
    if (!((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')))
      throw ApiError::bad_request("invalid referral code");
  return out;
}

}  // namespace

ReferralService::ReferralService(Database& db, const Config& cfg,
                                 std::shared_ptr<RebatePolicy> policy, Clock clock)
    : db_(db), cfg_(cfg), policy_(std::move(policy)), clock_(std::move(clock)) {
  if (!policy_) policy_ = std::make_shared<InactiveRebatePolicy>();
}

std::string ReferralService::ensure_code(std::string_view address) {
  {
    auto q = db_.prepare("SELECT code FROM referral_codes WHERE address = ?1");
    q.bind_text(1, address);
    if (q.step()) return q.get_text(0);
  }
  // 32^8 codes; retry on the (vanishingly rare) collision.
  for (int attempt = 0; attempt < 8; ++attempt) {
    const std::string code = crypto::random_code(kCodeLength);
    db_.prepare("INSERT OR IGNORE INTO referral_codes (address, code, created_at) "
                "VALUES (?1, ?2, ?3)")
        .bind_text(1, address)
        .bind_text(2, code)
        .bind_int(3, clock_())
        .exec();
    if (db_.changes() > 0) return code;
  }
  throw ApiError::unavailable("could not allocate a referral code; try again");
}

void ReferralService::bind(std::string_view referee, std::string_view code_in) {
  const std::string code = normalize_code(code_in);

  std::string referrer;
  {
    auto q = db_.prepare("SELECT address FROM referral_codes WHERE code = ?1");
    q.bind_text(1, code);
    if (!q.step()) throw ApiError::not_found("referral code not found");
    referrer = q.get_text(0);
  }
  if (referrer == referee) throw ApiError::bad_request("you cannot use your own referral code");
  {
    auto q = db_.prepare("SELECT 1 FROM referrals WHERE referee = ?1");
    q.bind_text(1, referee);
    if (q.step()) throw ApiError::conflict("this account already has a referrer");
  }
  {
    auto q = db_.prepare("SELECT 1 FROM referrals WHERE referee = ?1 AND referrer = ?2");
    q.bind_text(1, referrer).bind_text(2, referee);
    if (q.step()) throw ApiError::bad_request("mutual referrals are not allowed");
  }
  db_.prepare("INSERT INTO referrals (referee, referrer, code, bound_at) VALUES (?1, ?2, ?3, ?4)")
      .bind_text(1, referee)
      .bind_text(2, referrer)
      .bind_text(3, code)
      .bind_int(4, clock_())
      .exec();
}

json ReferralService::rebate_block(std::string_view referrer) {
  if (!policy_->active()) {
    return {{"status", "not_active"},
            {"policy", policy_->id()},
            {"eligible_fee_rebates", nullptr},
            {"earnings", nullptr},
            {"payable", nullptr},
            {"note",
             "Fee rebates are not active. No reward rate has been set and no rewards are "
             "payable. Referred activity is tracked so rebates can apply once a fee-sharing "
             "mechanism is live."}};
  }
  // Active policy: report strictly what the ledger contains.
  auto q = db_.prepare(
      "SELECT COALESCE(SUM(rebate), 0), "
      "COALESCE(SUM(CASE WHEN status = 'payable' THEN rebate ELSE 0 END), 0), "
      "COALESCE(SUM(CASE WHEN status = 'paid' THEN rebate ELSE 0 END), 0) "
      "FROM rebate_accruals WHERE referrer = ?1 AND status <> 'void'");
  q.bind_text(1, referrer);
  q.step();
  return {{"status", "active"},
          {"policy", policy_->id()},
          {"eligible_fee_rebates", q.get_dec(0).str()},
          {"earnings", q.get_dec(2).str()},
          {"payable", q.get_dec(1).str()}};
}

json ReferralService::summary(std::string_view address) {
  const std::string code = ensure_code(address);

  // Only fills executed after the referral was bound count as referred activity.
  auto q = db_.prepare(
      "SELECT (SELECT COUNT(*) FROM referrals WHERE referrer = ?1), "
      "COALESCE(SUM(f.notional), 0), COALESCE(SUM(f.fee), 0), COUNT(f.id) "
      "FROM referrals r JOIN fills f ON f.trader = r.referee AND f.executed_at >= r.bound_at "
      "WHERE r.referrer = ?1");
  q.bind_text(1, address);
  q.step();

  json referred_by = nullptr;
  {
    auto r = db_.prepare("SELECT referrer, bound_at FROM referrals WHERE referee = ?1");
    r.bind_text(1, address);
    if (r.step()) referred_by = {{"referrer", r.get_text(0)}, {"bound_at", r.get_int(1)}};
  }

  return {{"code", code},
          {"link", cfg_.public_base_url + "/?ref=" + code},
          {"referred_users", q.get_int(0)},
          {"referral_volume", q.get_dec(1).str()},
          {"referral_fees_paid", q.get_dec(2).str()},
          {"referral_trades", q.get_int(3)},
          {"activity_basis", "verified fills executed after the referral was bound"},
          {"rebates", rebate_block(address)},
          {"referred_by", referred_by}};
}

json ReferralService::history(std::string_view address, int page, int page_size) {
  if (page < 1) throw ApiError::bad_request("page must be >= 1");
  if (page_size < 1 || page_size > 100)
    throw ApiError::bad_request("page_size must be between 1 and 100");

  std::int64_t total = 0;
  {
    auto q = db_.prepare("SELECT COUNT(*) FROM referrals WHERE referrer = ?1");
    q.bind_text(1, address);
    q.step();
    total = q.get_int(0);
  }

  json rows = json::array();
  auto q = db_.prepare(
      "SELECT r.referee, r.bound_at, COALESCE(SUM(f.notional), 0), COALESCE(SUM(f.fee), 0), "
      "COUNT(f.id) FROM referrals r "
      "LEFT JOIN fills f ON f.trader = r.referee AND f.executed_at >= r.bound_at "
      "WHERE r.referrer = ?1 GROUP BY r.referee, r.bound_at "
      "ORDER BY r.bound_at DESC, r.referee ASC LIMIT ?2 OFFSET ?3");
  q.bind_text(1, address)
      .bind_int(2, page_size)
      .bind_int(3, static_cast<std::int64_t>(page - 1) * page_size);
  while (q.step()) {
    rows.push_back({{"referee", q.get_text(0)},
                    {"bound_at", q.get_int(1)},
                    {"volume", q.get_dec(2).str()},
                    {"fees_paid", q.get_dec(3).str()},
                    {"trades", q.get_int(4)}});
  }
  return {{"page", page},
          {"page_size", page_size},
          {"total", total},
          {"total_pages", (total + page_size - 1) / page_size},
          {"rebates_status", policy_->active() ? "active" : "not_active"},
          {"rows", rows}};
}

}  // namespace leverink
