#include "leverink/crypto/crypto.hpp"

#include <secp256k1.h>
#include <secp256k1_recovery.h>

namespace leverink::crypto {
namespace {

const secp256k1_context* context() {
  static const secp256k1_context* ctx = secp256k1_context_create(SECP256K1_CONTEXT_NONE);
  return ctx;
}

}  // namespace

Hash256 personal_sign_hash(std::string_view message) {
  std::string prefixed = "\x19";
  prefixed += "Ethereum Signed Message:\n";
  prefixed += std::to_string(message.size());
  prefixed += message;
  return keccak256(prefixed);
}

std::string address_from_uncompressed_pubkey(std::span<const std::uint8_t> pubkey65) {
  // Address = last 20 bytes of keccak256(X || Y), skipping the 0x04 prefix.
  const Hash256 h = keccak256(pubkey65.subspan(1));
  return "0x" + to_hex(std::span<const std::uint8_t>(h).subspan(12));
}

std::optional<std::string> recover_personal_sign_address(std::string_view message,
                                                         std::string_view signature_hex) {
  const auto sig = from_hex(signature_hex);
  if (!sig || sig->size() != 65) return std::nullopt;

  int recid = (*sig)[64];
  if (recid >= 27) recid -= 27;
  if (recid != 0 && recid != 1) return std::nullopt;

  secp256k1_ecdsa_recoverable_signature rsig;
  if (!secp256k1_ecdsa_recoverable_signature_parse_compact(context(), &rsig, sig->data(), recid))
    return std::nullopt;

  const Hash256 digest = personal_sign_hash(message);
  secp256k1_pubkey pubkey;
  if (!secp256k1_ecdsa_recover(context(), &pubkey, &rsig, digest.data())) return std::nullopt;

  std::uint8_t serialized[65];
  std::size_t len = sizeof serialized;
  secp256k1_ec_pubkey_serialize(context(), serialized, &len, &pubkey, SECP256K1_EC_UNCOMPRESSED);
  return address_from_uncompressed_pubkey(std::span<const std::uint8_t>(serialized, len));
}

}  // namespace leverink::crypto
