#include <doctest/doctest.h>

#include <string>

#include "leverink/crypto/crypto.hpp"
#include "test_util.hpp"

using namespace leverink::crypto;

TEST_CASE("keccak256 matches reference vectors") {
  CHECK(to_hex(keccak256(std::string_view(""))) ==
        "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  CHECK(to_hex(keccak256(std::string_view("abc"))) ==
        "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
  // Exactly one rate block (136 bytes) and a multi-block input.
  CHECK(to_hex(keccak256(std::string(136, 'a'))) ==
        "a6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e");
  CHECK(to_hex(keccak256(std::string(200, 'a'))) ==
        "96ea54061def936c4be90b518992fdc6f12f535068a256229aca54267b4d084d");
}

TEST_CASE("hex round-trips and rejects malformed input") {
  const auto bytes = from_hex("0xDEADbeef");
  REQUIRE(bytes.has_value());
  CHECK(to_hex(*bytes) == "deadbeef");
  CHECK_FALSE(from_hex("abc").has_value());
  CHECK_FALSE(from_hex("zz").has_value());
}

TEST_CASE("personal_sign recovery returns the signer's address") {
  const std::string message = "leverink.test wants you to sign in with your wallet";
  const std::string sig = testutil::personal_sign(testutil::test_key_one(), message);
  REQUIRE(sig.size() == 132);

  CHECK(recover_personal_sign_address(message, sig) == std::string(testutil::kKeyOneAddress));

  SUBCASE("a different message recovers a different address") {
    const auto other = recover_personal_sign_address(message + "!", sig);
    CHECK((!other.has_value() || *other != testutil::kKeyOneAddress));
  }
  SUBCASE("v may be 0/1 as well as 27/28") {
    std::string low_v = sig;
    const std::string v = sig.substr(130);
    low_v.replace(130, 2, v == "1b" ? "00" : "01");
    CHECK(recover_personal_sign_address(message, low_v) == std::string(testutil::kKeyOneAddress));
  }
  SUBCASE("malformed signatures are rejected") {
    CHECK_FALSE(recover_personal_sign_address(message, "0x1234").has_value());
    CHECK_FALSE(recover_personal_sign_address(message, "not hex").has_value());
    std::string bad_v = sig;
    bad_v.replace(130, 2, "05");
    CHECK_FALSE(recover_personal_sign_address(message, bad_v).has_value());
  }
}

TEST_CASE("random codes use the unambiguous alphabet") {
  const std::string code = random_code(64);
  CHECK(code.size() == 64);
  CHECK(code.find_first_of("01IO") == std::string::npos);
  CHECK(random_hex(32) != random_hex(32));
  CHECK(constant_time_equal("secret", "secret"));
  CHECK_FALSE(constant_time_equal("secret", "secreT"));
  CHECK_FALSE(constant_time_equal("secret", "secret1"));
}
