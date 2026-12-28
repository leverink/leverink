// Wallet sign-in: the user proves control of an address by signing a
// one-time challenge with personal_sign. No passwords, no private keys.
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
};

struct Session {
  std::string token;         // returned once; only its hash is stored
  std::string address;
  std::int64_t expires_at;
};

class AuthService {
 public:
  AuthService(Database& db, const Config& cfg, Clock clock);

  Challenge create_challenge(std::string_view address);
  // Verifies the signature over the stored challenge and opens a session.
  // The challenge is single-use. Throws ApiError(401) on any failure.
  Session verify(std::string_view address, std::string_view signature_hex);
  // Returns the session's address, or nullopt if the token is unknown/expired.
  std::optional<std::string> authenticate(std::string_view token);
  void logout(std::string_view token);
  void purge_expired();

 private:
  Database& db_;
  const Config& cfg_;
  Clock clock_;
};

}  // namespace leverink
