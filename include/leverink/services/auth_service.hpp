// Wallet sign-in: the user proves control of an address by signing a
// one-time challenge with personal_sign. No passwords, no private keys.
//
// Two modes:
//  * Database mode (default): challenges and sessions are rows in SQLite.
//    Challenges are strictly single-use and sessions can be revoked.
//  * Stateless mode (config.session_secret set): challenges and session tokens
//    are signed with the server secret and nothing is stored, so sign-in works
//    across several server instances that do not share a database. Trade-off:
//    a challenge can be replayed until it expires (5 minutes by default) and a
//    token cannot be revoked server-side before its expiry.
#pragma once

#include <optional>
#include <string>
#include <string_view>

#include "leverink/config.hpp"
#include "leverink/core/types.hpp"
#include "leverink/storage/database.hpp"

namespace leverink {

struct Challenge {
  std::string message;       // exact text the wallet must sign
  std::int64_t expires_at;
  std::string ticket;        // stateless mode only: echo back to verify()
};

struct Session {
  std::string token;         // bearer token
  std::string address;
  std::int64_t expires_at;
};

class AuthService {
 public:
  AuthService(Database& db, const Config& cfg, Clock clock);

  Challenge create_challenge(std::string_view address);
  // Verifies the signature over the challenge and opens a session. `message`
  // and `ticket` are required in stateless mode and ignored otherwise.
  // Throws ApiError(401) on any failure.
  Session verify(std::string_view address, std::string_view signature_hex,
                 std::string_view message = {}, std::string_view ticket = {});
  // Returns the session's address, or nullopt if the token is invalid/expired.
  std::optional<std::string> authenticate(std::string_view token);
  void logout(std::string_view token);
  void purge_expired();

 private:
  bool stateless() const { return !cfg_.session_secret.empty(); }

  Database& db_;
  const Config& cfg_;
  Clock clock_;
};

}  // namespace leverink
