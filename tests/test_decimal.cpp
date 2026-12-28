#include <doctest/doctest.h>

#include "leverink/core/decimal.hpp"

using leverink::Decimal;

TEST_CASE("decimal parses and prints exactly") {
  CHECK(Decimal::must_parse("0").str() == "0");
  CHECK(Decimal::must_parse("1.5").str() == "1.5");
  CHECK(Decimal::must_parse("-0.00000001").str() == "-0.00000001");
  CHECK(Decimal::must_parse("+42").str() == "42");
  CHECK(Decimal::must_parse("67250.10").str() == "67250.1");
  CHECK(Decimal::must_parse("0.1").raw() == 10'000'000);
}

TEST_CASE("decimal rejects malformed or lossy input") {
  for (const char* bad : {"", ".", "1.", ".5", "abc", "1e5", "1,000", "1.123456789", "--1",
                          " 1", "1 ", "9999999999999", "0x10", "NaN"})
    CHECK_MESSAGE(!Decimal::parse(bad).has_value(), bad);
}

TEST_CASE("decimal arithmetic has no binary rounding error") {
  const Decimal a = Decimal::must_parse("0.1");
  const Decimal b = Decimal::must_parse("0.2");
  CHECK(a + b == Decimal::must_parse("0.3"));
  CHECK((Decimal::must_parse("67250.5") * Decimal::must_parse("0.0005")).str() == "33.62525");
  CHECK((Decimal::from_int(1) / Decimal::from_int(3)).str() == "0.33333333");
  CHECK((Decimal::from_int(-1) / Decimal::from_int(3)).str() == "-0.33333333");
  CHECK(Decimal::must_parse("-2.5").abs() == Decimal::must_parse("2.5"));
  CHECK(Decimal::must_parse("1.5") < Decimal::must_parse("1.50000001"));
}

TEST_CASE("decimal overflow and division by zero throw instead of wrapping") {
  const Decimal big = Decimal::must_parse("90000000000");
  CHECK_THROWS_AS(big + big, std::overflow_error);
  CHECK_THROWS_AS(big * big, std::overflow_error);
  CHECK_THROWS_AS(Decimal::from_int(1) / Decimal(), std::domain_error);
}
