#include "leverink/services/auth_service.hpp"

#include <ctime>

#include "leverink/crypto/crypto.hpp"

namespace leverink {
namespace {

constexpr std::string_view kTokenPrefix = "v1.";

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

// Parses a positive decimal timestamp; nullopt on anything else.
std::optional<std::int64_t> parse_ms(std::string_view s) {
  if (s.empty() || s.size() > 15) return std::nullopt;
  std::int64_t v = 0;
  for (char c : s) {
    if (c < '0' || c > '9') return std::nullopt;
    v = v * 10 + (c - '0');
  }
  return v;
}

std::string challenge_mac(const std::string& secret, const std::string& address,
                          std::int64_t expires_at, std::string_view message) {
  return crypto::mac_hex(secret, "challenge|" + address + "|" + std::to_string(expires_at) + "|" +
                                     std::string(message));
}

std::string session_mac(const std::string& secret, const std::string& address,
                        std::int64_t expires_at) {
  return crypto::mac_hex(secret, "session|" + address + "|" + std::to_string(expires_at));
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

  if (stateless()) {
    c.ticket = std::to_string(c.expires_at) + "." +
               challenge_mac(cfg_.session_secret, addr, c.expires_at, c.message);
    return c;
  }

  db_.prepare("INSERT INTO auth_challenges (address, message, expires_at) VALUES (?1, ?2, ?3) "
              "ON CONFLICT (address) DO UPDATE SET message = excluded.message, "
              "expires_at = excluded.expires_at")
      .bind_text(1, addr)
      .bind_text(2, c.message)
      .bind_int(3, c.expires_at)
      .exec();
  return c;
}

Session AuthService::verify(std::string_view address, std::string_view signature_hex,
                            std::string_view message_in, std::string_view ticket) {
  const std::string addr = require_address(address);
  const std::int64_t now = clock_();

  std::string message;
  std::int64_t expires_at = 0;

  if (stateless()) {
    // The ticket proves this server issued exactly this message for this address.
    const auto dot = ticket.find('.');
    const auto ticket_expiry =
        dot == std::string_view::npos ? std::nullopt : parse_ms(ticket.substr(0, dot));
    if (message_in.empty() || !ticket_expiry)
      throw ApiError::unauthorized("sign-in challenge is missing or malformed");
    const std::string expected =
        challenge_mac(cfg_.session_secret, addr, *ticket_expiry, message_in);
    if (!crypto::constant_time_equal(ticket.substr(dot + 1), expected))
      throw ApiError::unauthorized("sign-in challenge is not valid for this address");
    message = std::string(message_in);
    expires_at = *ticket_expiry;
  } else {
    {
      auto q = db_.prepare("SELECT message, expires_at FROM auth_challenges WHERE address = ?1");
      q.bind_text(1, addr);
      if (!q.step()) throw ApiError::unauthorized("no sign-in challenge for this address");
      message = q.get_text(0);
      expires_at = q.get_int(1);
    }
    // Single use: consumed whether or not the signature turns out to be valid.
    db_.prepare("DELETE FROM auth_challenges WHERE address = ?1").bind_text(1, addr).exec();
  }

  if (expires_at <= now) throw ApiError::unauthorized("sign-in challenge expired");
  const auto signer = crypto::recover_personal_sign_address(message, signature_hex);
  if (!signer || !crypto::constant_time_equal(*signer, addr))
    throw ApiError::unauthorized("signature does not match address");

  Session s;
  s.address = addr;
  s.expires_at = now + cfg_.session_ttl_ms;
  if (stateless()) {
    s.token = std::string(kTokenPrefix) + addr + "." + std::to_string(s.expires_at) + "." +
              session_mac(cfg_.session_secret, addr, s.expires_at);
  } else {
    s.token = crypto::random_hex(32);
    db_.prepare("INSERT INTO sessions (token_hash, address, created_at, expires_at) "
                "VALUES (?1, ?2, ?3, ?4)")
        .bind_text(1, hash_token(s.token))
        .bind_text(2, addr)
        .bind_int(3, now)
        .bind_int(4, s.expires_at)
        .exec();
  }
  db_.prepare("INSERT OR IGNORE INTO profiles (address, created_at, updated_at) "
              "VALUES (?1, ?2, ?2)")
      .bind_text(1, addr)
      .bind_int(2, now)
      .exec();
  return s;
}

std::optional<std::string> AuthService::authenticate(std::string_view token) {
  if (stateless()) {
    // v1.<address>.<expires_ms>.<mac>
    if (token.size() > 200 || token.substr(0, kTokenPrefix.size()) != kTokenPrefix)
      return std::nullopt;
    const std::string_view rest = token.substr(kTokenPrefix.size());
    const auto d1 = rest.find('.');
    const auto d2 = d1 == std::string_view::npos ? d1 : rest.find('.', d1 + 1);
    if (d2 == std::string_view::npos) return std::nullopt;
    const auto addr = normalize_address(rest.substr(0, d1));
    const auto expires_at = parse_ms(rest.substr(d1 + 1, d2 - d1 - 1));
    if (!addr || !expires_at || *expires_at <= clock_()) return std::nullopt;
    if (!crypto::constant_time_equal(rest.substr(d2 + 1),
                                     session_mac(cfg_.session_secret, *addr, *expires_at)))
      return std::nullopt;
    return addr;
  }

  if (token.size() != 64) return std::nullopt;
  auto q = db_.prepare("SELECT address FROM sessions WHERE token_hash = ?1 AND expires_at > ?2");
  q.bind_text(1, hash_token(token)).bind_int(2, clock_());
  if (!q.step()) return std::nullopt;
  return q.get_text(0);
}

void AuthService::logout(std::string_view token) {
  // Stateless tokens cannot be revoked; the client simply discards them.
  if (stateless()) return;
  db_.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind_text(1, hash_token(token)).exec();
}

void AuthService::purge_expired() {
  const std::int64_t now = clock_();
  db_.prepare("DELETE FROM sessions WHERE expires_at <= ?1").bind_int(1, now).exec();
  db_.prepare("DELETE FROM auth_challenges WHERE expires_at <= ?1").bind_int(1, now).exec();
}

}  // namespace leverink
