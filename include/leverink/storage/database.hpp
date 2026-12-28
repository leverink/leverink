// Thin RAII wrapper over SQLite. All statements are prepared and parameterised;
// no SQL is ever built from user input.
#pragma once

#include <cstdint>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>

#include "leverink/core/decimal.hpp"

struct sqlite3;
struct sqlite3_stmt;

namespace leverink {

class Statement {
 public:
  Statement(sqlite3* db, std::string_view sql);
  ~Statement();
  Statement(Statement&& other) noexcept;
  Statement(const Statement&) = delete;
  Statement& operator=(const Statement&) = delete;

  // Parameters are 1-indexed, as in SQLite.
  Statement& bind_int(int idx, std::int64_t v);
  Statement& bind_text(int idx, std::string_view v);
  Statement& bind_null(int idx);
  Statement& bind_dec(int idx, Decimal v) { return bind_int(idx, v.raw()); }
  Statement& bind_opt_dec(int idx, const std::optional<Decimal>& v) {
    return v ? bind_int(idx, v->raw()) : bind_null(idx);
  }
  Statement& bind_opt_text(int idx, const std::optional<std::string>& v) {
    return v ? bind_text(idx, *v) : bind_null(idx);
  }

  bool step();   // true while a row is available
  void exec();   // run to completion, discarding rows
  void reset();

  // Columns are 0-indexed.
  bool is_null(int col) const;
  std::int64_t get_int(int col) const;
  std::string get_text(int col) const;
  Decimal get_dec(int col) const { return Decimal::from_raw(get_int(col)); }
  std::optional<Decimal> get_opt_dec(int col) const {
    return is_null(col) ? std::nullopt : std::optional<Decimal>(get_dec(col));
  }
  std::optional<std::string> get_opt_text(int col) const {
    return is_null(col) ? std::nullopt : std::optional<std::string>(get_text(col));
  }

 private:
  sqlite3* db_;
  sqlite3_stmt* stmt_ = nullptr;
};

class Database {
 public:
  // Use ":memory:" for an ephemeral database (tests).
  explicit Database(const std::string& path);
  ~Database();
  Database(const Database&) = delete;
  Database& operator=(const Database&) = delete;

  Statement prepare(std::string_view sql);
  void exec(const std::string& sql);
  std::int64_t last_insert_rowid() const;
  int changes() const;

  // The connection is shared; hold this for the duration of a request.
  std::unique_lock<std::recursive_mutex> lock() {
    return std::unique_lock<std::recursive_mutex>(mutex_);
  }

 private:
  sqlite3* db_ = nullptr;
  std::recursive_mutex mutex_;
};

// Rolls back on destruction unless commit() was called.
class Transaction {
 public:
  explicit Transaction(Database& db);
  ~Transaction();
  void commit();

 private:
  Database& db_;
  bool done_ = false;
};

// Applies any pending schema migrations. Idempotent.
void migrate(Database& db);

}  // namespace leverink
