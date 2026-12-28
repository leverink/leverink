#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace leverink::crypto {

using Hash256 = std::array<std::uint8_t, 32>;

// ---------------------------------------------------------------------- hex
std::string to_hex(std::span<const std::uint8_t> bytes);
// Accepts an optional "0x" prefix. Returns nullopt on malformed input.
std::optional<std::vector<std::uint8_t>> from_hex(std::string_view hex);

// ------------------------------------------------------------------- keccak
// Keccak-256 as used by Ethereum (original padding, not NIST SHA3-256).
Hash256 keccak256(std::span<const std::uint8_t> data);
Hash256 keccak256(std::string_view data);

// ----------------------------------------------------------- wallet signing
// Hash of an EIP-191 "personal_sign" message.
Hash256 personal_sign_hash(std::string_view message);

// Recovers the lowercase 0x address that produced `signature_hex`
// (65 bytes: r || s || v, v in {0,1,27,28}) over `message` with personal_sign.
// Returns nullopt if the signature is malformed or recovery fails.
// Note: contract wallets (EIP-1271) cannot be verified this way.
std::optional<std::string> recover_personal_sign_address(std::string_view message,
                                                         std::string_view signature_hex);

// Derives the 0x address from a 65-byte uncompressed public key (0x04 || X || Y).
std::string address_from_uncompressed_pubkey(std::span<const std::uint8_t> pubkey65);

// ------------------------------------------------------------------- random
// Cryptographically secure random bytes from the OS. Throws on failure.
void random_bytes(std::uint8_t* out, std::size_t n);
std::string random_hex(std::size_t n_bytes);
// Random string over a 32-symbol unambiguous alphabet (no 0/O/1/I).
std::string random_code(std::size_t length);

// Keyed MAC (hex) built on Keccak-256, used to sign stateless session tokens.
// Prefixing the key is sound for sponge hashes (no length-extension).
std::string mac_hex(std::string_view secret, std::string_view data);

// Constant-time string comparison for secrets.
bool constant_time_equal(std::string_view a, std::string_view b);

}  // namespace leverink::crypto
