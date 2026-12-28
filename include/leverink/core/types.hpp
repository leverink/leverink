#pragma once

#include <chrono>
#include <cstdint>
#include <functional>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>

namespace leverink {

// ------------------------------------------------------------------- errors
// Thrown by services; the HTTP layer maps it to a JSON error response.
class ApiError : public std::runtime_error {
 public:
  ApiError(int status, std::string code, const std::string& message)
      : std::runtime_error(message), status_(status), code_(std::move(code)) {}

  int status() const noexcept { return status_; }
  const std::string& code() const noexcept { return code_; }

  static ApiError bad_request(const std::string& m) { return {400, "bad_request", m}; }
  static ApiError unauthorized(const std::string& m) { return {401, "unauthorized", m}; }
  static ApiError forbidden(const std::string& m) { return {403, "forbidden", m}; }
  static ApiError not_found(const std::string& m) { return {404, "not_found", m}; }
  static ApiError conflict(const std::string& m) { return {409, "conflict", m}; }
  static ApiError unavailable(const std::string& m) { return {503, "unavailable", m}; }

 private:
  int status_;
  std::string code_;
};

// -------------------------------------------------------------------- clock
// Unix time in milliseconds. Injected so tests control time.
using Clock = std::function<std::int64_t()>;

inline std::int64_t system_now_ms() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

// ------------------------------------------------------------------ domain
enum class Direction { Long, Short };

inline std::optional<Direction> parse_direction(std::string_view s) {
  if (s == "long") return Direction::Long;
  if (s == "short") return Direction::Short;
  return std::nullopt;
}
inline const char* to_string(Direction d) { return d == Direction::Long ? "long" : "short"; }

// Returns the lowercase "0x…" form of a 20-byte EVM address, or nullopt.
inline std::optional<std::string> normalize_address(std::string_view s) {
  if (s.size() != 42 || s[0] != '0' || (s[1] != 'x' && s[1] != 'X')) return std::nullopt;
  std::string out = "0x";
  for (std::size_t i = 2; i < s.size(); ++i) {
    char c = s[i];
    if (c >= 'A' && c <= 'F') c = static_cast<char>(c - 'A' + 'a');
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return std::nullopt;
    out += c;
  }
  return out;
}

// Market symbols look like "BTC-PERP".
inline bool is_valid_market_symbol(std::string_view s) {
  if (s.size() < 3 || s.size() > 24) return false;
  for (char c : s)
    if (!((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-')) return false;
  return true;
}

// Watchlist entries may name any market the client lists (e.g. "kPEPE-PERP"),
// so mixed case is allowed; the character set stays strictly limited.
inline bool is_valid_watch_symbol(std::string_view s) {
  if (s.size() < 3 || s.size() > 24) return false;
  for (char c : s)
    if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-'))
      return false;
  return true;
}

}  // namespace leverink
