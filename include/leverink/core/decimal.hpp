// Fixed-point decimal for prices, sizes and money.
//
// Binary floating point is never used for financial values in this codebase.
// A Decimal is a signed 64-bit integer scaled by 1e8; intermediate products
// use 128-bit arithmetic and every operation is overflow-checked.
// Multiplication and division truncate toward zero at the 8th decimal place.
#pragma once

#include <compare>
#include <cstdint>
#include <cstdio>
#include <limits>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>

namespace leverink {

__extension__ typedef __int128 int128_t;

class Decimal {
 public:
  static constexpr std::int64_t kScale = 100'000'000;
  static constexpr int kDigits = 8;

  constexpr Decimal() noexcept = default;

  static constexpr Decimal from_raw(std::int64_t raw) noexcept {
    Decimal d;
    d.raw_ = raw;
    return d;
  }
  static Decimal from_int(std::int64_t v) { return from_wide(static_cast<int128_t>(v) * kScale); }

  // Accepts "[+-]digits[.digits]" with at most 8 fractional digits.
  // Exponents, thousands separators and excess precision are rejected.
  static std::optional<Decimal> parse(std::string_view s) noexcept {
    if (s.empty() || s.size() > 40) return std::nullopt;
    std::size_t i = 0;
    bool neg = false;
    if (s[0] == '-' || s[0] == '+') {
      neg = s[0] == '-';
      i = 1;
    }
    int128_t whole = 0;
    int whole_digits = 0;
    while (i < s.size() && s[i] >= '0' && s[i] <= '9') {
      whole = whole * 10 + (s[i] - '0');
      if (++whole_digits > 12) return std::nullopt;
      ++i;
    }
    if (whole_digits == 0) return std::nullopt;
    int128_t frac = 0;
    int frac_digits = 0;
    if (i < s.size() && s[i] == '.') {
      ++i;
      while (i < s.size() && s[i] >= '0' && s[i] <= '9') {
        if (frac_digits == kDigits) return std::nullopt;
        frac = frac * 10 + (s[i] - '0');
        ++frac_digits;
        ++i;
      }
      if (frac_digits == 0) return std::nullopt;
    }
    if (i != s.size()) return std::nullopt;
    for (int k = frac_digits; k < kDigits; ++k) frac *= 10;
    int128_t v = whole * kScale + frac;
    if (neg) v = -v;
    if (v > std::numeric_limits<std::int64_t>::max() ||
        v < std::numeric_limits<std::int64_t>::min())
      return std::nullopt;
    return from_raw(static_cast<std::int64_t>(v));
  }

  static Decimal must_parse(std::string_view s) {
    auto d = parse(s);
    if (!d) throw std::invalid_argument("invalid decimal: " + std::string(s));
    return *d;
  }

  constexpr std::int64_t raw() const noexcept { return raw_; }
  constexpr bool is_zero() const noexcept { return raw_ == 0; }
  constexpr bool is_negative() const noexcept { return raw_ < 0; }
  constexpr bool is_positive() const noexcept { return raw_ > 0; }

  Decimal abs() const { return raw_ < 0 ? -*this : *this; }

  std::string str() const {
    int128_t v = raw_;
    const bool neg = v < 0;
    if (neg) v = -v;
    const auto whole = static_cast<unsigned long long>(v / kScale);
    const auto frac = static_cast<unsigned long long>(v % kScale);
    std::string out = neg ? "-" : "";
    out += std::to_string(whole);
    if (frac != 0) {
      char buf[16];
      std::snprintf(buf, sizeof buf, "%08llu", frac);
      std::string f(buf);
      while (!f.empty() && f.back() == '0') f.pop_back();
      out += '.';
      out += f;
    }
    return out;
  }

  Decimal operator-() const { return from_wide(-static_cast<int128_t>(raw_)); }

  friend Decimal operator+(Decimal a, Decimal b) {
    return from_wide(static_cast<int128_t>(a.raw_) + b.raw_);
  }
  friend Decimal operator-(Decimal a, Decimal b) {
    return from_wide(static_cast<int128_t>(a.raw_) - b.raw_);
  }
  friend Decimal operator*(Decimal a, Decimal b) {
    return from_wide(static_cast<int128_t>(a.raw_) * b.raw_ / kScale);
  }
  friend Decimal operator/(Decimal a, Decimal b) {
    if (b.raw_ == 0) throw std::domain_error("decimal division by zero");
    return from_wide(static_cast<int128_t>(a.raw_) * kScale / b.raw_);
  }
  Decimal& operator+=(Decimal o) { return *this = *this + o; }
  Decimal& operator-=(Decimal o) { return *this = *this - o; }

  friend constexpr auto operator<=>(const Decimal&, const Decimal&) = default;

 private:
  static Decimal from_wide(int128_t v) {
    if (v > std::numeric_limits<std::int64_t>::max() ||
        v < std::numeric_limits<std::int64_t>::min())
      throw std::overflow_error("decimal overflow");
    return from_raw(static_cast<std::int64_t>(v));
  }

  std::int64_t raw_ = 0;
};

}  // namespace leverink
