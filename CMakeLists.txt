cmake_minimum_required(VERSION 3.20)
project(leverink VERSION 0.1.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release)
endif()

option(LEVERINK_BUILD_TESTS "Build unit tests" ON)

# ---------------------------------------------------------------- dependencies
include(FetchContent)
set(FETCHCONTENT_QUIET ON)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)

find_package(SQLite3 REQUIRED)
find_package(Threads REQUIRED)

FetchContent_Declare(json
  GIT_REPOSITORY https://github.com/nlohmann/json.git
  GIT_TAG v3.11.3 GIT_SHALLOW TRUE)

FetchContent_Declare(httplib
  GIT_REPOSITORY https://github.com/yhirose/cpp-httplib.git
  GIT_TAG v0.18.7 GIT_SHALLOW TRUE)

# secp256k1 with public-key recovery: used to verify wallet signatures.
set(SECP256K1_ENABLE_MODULE_RECOVERY ON CACHE BOOL "" FORCE)
set(SECP256K1_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(SECP256K1_BUILD_EXHAUSTIVE_TESTS OFF CACHE BOOL "" FORCE)
set(SECP256K1_BUILD_BENCHMARK OFF CACHE BOOL "" FORCE)
set(SECP256K1_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(SECP256K1_BUILD_CTIME_TESTS OFF CACHE BOOL "" FORCE)
set(SECP256K1_DISABLE_SHARED ON CACHE BOOL "" FORCE)
FetchContent_Declare(secp256k1
  GIT_REPOSITORY https://github.com/bitcoin-core/secp256k1.git
  GIT_TAG v0.5.1 GIT_SHALLOW TRUE)

set(HTTPLIB_COMPILE OFF CACHE BOOL "" FORCE)
set(HTTPLIB_REQUIRE_OPENSSL OFF CACHE BOOL "" FORCE)
set(HTTPLIB_USE_OPENSSL_IF_AVAILABLE OFF CACHE BOOL "" FORCE)
set(HTTPLIB_USE_ZLIB_IF_AVAILABLE OFF CACHE BOOL "" FORCE)
set(HTTPLIB_USE_BROTLI_IF_AVAILABLE OFF CACHE BOOL "" FORCE)
set(JSON_BuildTests OFF CACHE INTERNAL "")

FetchContent_MakeAvailable(json httplib secp256k1)

# ---------------------------------------------------------------- core library
add_library(leverink_core STATIC
  src/config.cpp
  src/crypto/keccak.cpp
  src/crypto/eth_signature.cpp
  src/crypto/random.cpp
  src/storage/database.cpp
  src/storage/migrations.cpp
  src/risk/calculators.cpp
  src/services/auth_service.cpp
  src/services/ingest_service.cpp
  src/services/market_service.cpp
  src/services/leaderboard_service.cpp
  src/services/profile_service.cpp
  src/services/watchlist_service.cpp
  src/services/referral_service.cpp
  src/services/risk_service.cpp
  src/http/api_server.cpp)

target_include_directories(leverink_core PUBLIC include)
target_link_libraries(leverink_core PUBLIC
  nlohmann_json::nlohmann_json httplib::httplib SQLite::SQLite3 Threads::Threads
  PRIVATE secp256k1)

if(MSVC)
  target_compile_options(leverink_core PRIVATE /W4)
else()
  target_compile_options(leverink_core PRIVATE -Wall -Wextra -Wshadow -Wconversion -Wno-sign-conversion)
endif()

add_executable(leverinkd src/main.cpp)
target_link_libraries(leverinkd PRIVATE leverink_core)

# ----------------------------------------------------------------------- tests
if(LEVERINK_BUILD_TESTS)
  FetchContent_Declare(doctest
    GIT_REPOSITORY https://github.com/doctest/doctest.git
    GIT_TAG v2.4.11 GIT_SHALLOW TRUE)
  FetchContent_MakeAvailable(doctest)

  enable_testing()
  add_executable(leverink_tests
    tests/test_main.cpp
    tests/test_decimal.cpp
    tests/test_crypto.cpp
    tests/test_calculators.cpp
    tests/test_services.cpp)
  target_link_libraries(leverink_tests PRIVATE leverink_core doctest::doctest secp256k1)
  add_test(NAME leverink_tests COMMAND leverink_tests)
endif()
