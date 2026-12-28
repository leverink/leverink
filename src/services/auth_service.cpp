#include "leverink/services/auth_service.hpp"

#include <ctime>

#include "leverink/crypto/crypto.hpp"

namespace leverink {
namespace {

std::string iso8601(std::int64_t ms) {
  const std::time_t t = static_cast<std::time_t>(ms / 1000);
  std::tm tm{};
#if defined(_WIN32)
  gmtime_s(&tm, &t);
#else
  gmtime_r(&t, &tm);
#endif
  char buf[32];
  std::strftime(buf, sizeof buf, "%Y-%m-%dT%H:%M:%SZ", &tm);
  return buf;
}

std::string hash_token(std::string_view token) {
  return crypto::to_hex(crypto::keccak256(token));
}

std::string require_address(std::string_view address) {
  auto a = normalize_address(address);
  if (!a) throw ApiError::bad_request("address must be a 0x-prefixed 20-byte hex string");
  return *a;
}

}  // namespace

AuthService::AuthService(Database& db, const Config& cfg, Clock clock)
    : db_(db), cfg_(cfg), clock_(std::move(clock)) {}

Challenge AuthService::create_challenge(std::string_view address) {
  const std::string addr = require_address(address);
  const std::int64_t now = clock_();
  Challenge c;
  c.expires_at = now + cfg_.challenge_ttl_ms;
  c.message = cfg_.auth_domain + " wants you to sign in with your wallet:\n" + addr +
              "\n\nSign in to LEVERINK. This request will not trigger a blockchain "
              "transaction or cost any fees.\n\nNonce: " +
              crypto::random_hex(16) + "\nIssued At: " + iso8601(now) +
              "\nExpiration Time: " + iso8601(c.expires_at);

  db_.prepare("INSERT INTO auth_challenges (address, message, expires_at) VALUES (?1, ?2, ?3) "
              "ON CONFLICT (address) DO UPDATE SET message = excluded.message, "
              "expires_at = excluded.expires_at")
      .bind_text(1, addr)
      .bind_text(2, c.message)
      .bind_int(3, c.expires_at)
      .exec();
  return c;
}

Session AuthService::verify(std::string_view address, std::string_view signature_hex) {
  const std::string addr = require_address(address);
  const std::int64_t now = clock_();

  std::string message;
  std::int64_t expires_at = 0;
  {
    auto q = db_.prepare("SELECT message, expires_at FROM auth_challenges WHERE address = ?1");
    q.bind_text(1, addr);
    if (!q.step()) throw ApiError::unauthorized("no sign-in challenge for this address");
    message = q.get_text(0);
    expires_at = q.get_int(1);
  }
  // Single use: consumed whether or not the signature turns out to be valid.
  db_.prepare("DELETE FROM auth_challenges WHERE address = ?1").bind_text(1, addr).exec();

  if (expires_at <= now) throw ApiError::unauthorized("sign-in challenge expired");
  const auto signer = crypto::recover_personal_sign_address(message, signature_hex);
  if (!signer || !crypto::constant_time_equal(*signer, addr))
    throw ApiError::unauthorized("signature does not match address");

  Session s;
  s.token = crypto::random_hex(32);
  s.address = addr;
  s.expires_at = now + cfg_.session_ttl_ms;
  db_.prepare("INSERT INTO sessions (token_hash, address, created_at, expires_at) "
              "VALUES (?1, ?2, ?3, ?4)")
      .bind_text(1, hash_token(s.token))
      .bind_text(2, addr)
      .bind_int(3, now)
      .bind_int(4, s.expires_at)
      .exec();
  db_.prepare("INSERT OR IGNORE INTO profiles (address, created_at, updated_at) "
              "VALUES (?1, ?2, ?2)")
      .bind_text(1, addr)
      .bind_int(2, now)
      .exec();
  return s;
}

std::optional<std::string> AuthService::authenticate(std::string_view token) {
  if (token.size() != 64) return std::nullopt;
  auto q = db_.prepare("SELECT address FROM sessions WHERE token_hash = ?1 AND expires_at > ?2");
  q.bind_text(1, hash_token(token)).bind_int(2, clock_());
  if (!q.step()) return std::nullopt;
  return q.get_text(0);
}

void AuthService::logout(std::string_view token) {
  db_.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind_text(1, hash_token(token)).exec();
}

void AuthService::purge_expired() {
  const std::int64_t now = clock_();
  db_.prepare("DELETE FROM sessions WHERE expires_at <= ?1").bind_int(1, now).exec();
  db_.prepare("DELETE FROM auth_challenges WHERE expires_at <= ?1").bind_int(1, now).exec();
}

}  // namespace leverink
