#pragma once

#include <array>
#include <cstdint>
#include <string>
#include <string_view>

#include <secp256k1.h>
#include <secp256k1_recovery.h>

#include "leverink/config.hpp"
#include "leverink/crypto/crypto.hpp"

namespace testutil {

// Private key 0x…01. Its address is a well-known test vector.
inline std::array<std::uint8_t, 32> test_key_one() {
  std::array<std::uint8_t, 32> k{};
  k[31] = 1;
  return k;
}
inline const char* kKeyOneAddress = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";

// Signs like a wallet's personal_sign and returns "0x" + r || s || v.
inline std::string personal_sign(const std::array<std::uint8_t, 32>& seckey,
                                 std::string_view message) {
  static secp256k1_context* ctx = secp256k1_context_create(SECP256K1_CONTEXT_NONE);
  const auto digest = leverink::crypto::personal_sign_hash(message);
  secp256k1_ecdsa_recoverable_signature sig;
  if (!secp256k1_ecdsa_sign_recoverable(ctx, &sig, digest.data(), seckey.data(), nullptr, nullptr))
    return {};
  std::array<std::uint8_t, 65> out{};
  int recid = 0;
  secp256k1_ecdsa_recoverable_signature_serialize_compact(ctx, out.data(), &recid, &sig);
  out[64] = static_cast<std::uint8_t>(27 + recid);
  return "0x" + leverink::crypto::to_hex(out);
}

inline leverink::Config test_config() {
  const auto market = [](const char* symbol, const char* base) {
    return nlohmann::json{{"symbol", symbol},
                          {"base", base},
                          {"quote", "USD"},
                          {"max_leverage", "50"},
                          {"maintenance_margin_rate", "0.005"},
                          {"taker_fee_rate", "0.0005"},
                          {"maker_fee_rate", "0.0002"},
                          {"spec_source", "unit-test fixture"}};
  };
  return leverink::parse_config(
      {{"server", {{"public_base_url", "https://leverink.test/"}}},
       {"auth", {{"domain", "leverink.test"}}},
       {"markets",
        {market("BTC-PERP", "BTC"), market("ETH-PERP", "ETH"), market("SOL-PERP", "SOL")}}});
}

}  // namespace testutil
