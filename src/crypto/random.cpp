#include "leverink/crypto/crypto.hpp"

#include <fstream>
#include <random>
#include <stdexcept>
#include <vector>

namespace leverink::crypto {

void random_bytes(std::uint8_t* out, std::size_t n) {
#if defined(_WIN32)
  // MSVC's std::random_device is backed by the system CSPRNG.
  std::random_device rd;
  for (std::size_t i = 0; i < n; ++i) out[i] = static_cast<std::uint8_t>(rd());
#else
  std::ifstream urandom("/dev/urandom", std::ios::binary);
  if (!urandom.read(reinterpret_cast<char*>(out), static_cast<std::streamsize>(n)))
    throw std::runtime_error("failed to read from /dev/urandom");
#endif
}

std::string random_hex(std::size_t n_bytes) {
  std::vector<std::uint8_t> buf(n_bytes);
  random_bytes(buf.data(), buf.size());
  return to_hex(buf);
}

std::string random_code(std::size_t length) {
  // Exactly 32 symbols, so masking a byte with 31 introduces no modulo bias.
  static constexpr std::string_view kAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  static_assert(kAlphabet.size() == 32);
  std::vector<std::uint8_t> buf(length);
  random_bytes(buf.data(), buf.size());
  std::string out;
  out.reserve(length);
  for (std::uint8_t b : buf) out += kAlphabet[b & 31u];
  return out;
}

}  // namespace leverink::crypto
