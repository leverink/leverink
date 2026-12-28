// Entry point for verified data pushed by the venue indexer. This is the only
// way trading data enters the system: nothing else writes fills, positions or
// account snapshots, and nothing in the application invents them.
#pragma once

#include <optional>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "leverink/config.hpp"
#include "leverink/core/types.hpp"
#include "leverink/storage/database.hpp"

namespace leverink {

struct FillInput {
  std::string venue_fill_id;          // unique id assigned by the venue
  std::string trader;                 // 0x address
  std::string market;
  std::string side;                   // "buy" | "sell"
  Decimal price;
  Decimal size;
  Decimal fee;                        // paid by the trader; negative = rebate
  Decimal realized_pnl;               // as reported by the venue, before fees
  bool is_close = false;              // fill reduced or closed a position
  std::optional<Decimal> margin_used; // margin backing the closed size, if known
  std::int64_t executed_at = 0;
};

struct PositionInput {
  std::string market;
  Direction direction = Direction::Long;
  Decimal size;
  Decimal entry_price;
  Decimal margin;
  std::optional<Decimal> liquidation_price;   // venue-reported, if available
};

struct AccountInput {
  Decimal equity;
  Decimal margin_used;
};

struct IngestResult {
  int inserted = 0;
  int duplicates = 0;
};

class IngestService {
 public:
  IngestService(Database& db, const Config& cfg, Clock clock);

  // Idempotent on venue_fill_id; the whole batch is one transaction.
  IngestResult ingest_fills(const std::string& source, const std::vector<FillInput>& fills);

  // Replaces the trader's open-position snapshot.
  void replace_positions(const std::string& source, const std::string& trader,
                         const AccountInput& account, const std::vector<PositionInput>& positions);

  // The indexer reports how far it has synced and whether history is complete.
  void set_sync_state(const std::string& source, std::int64_t synced_through,
                      bool backfill_complete);

  // Provenance block attached to every response built from trading data.
  nlohmann::json data_status();

 private:
  Database& db_;
  const Config& cfg_;
  Clock clock_;
};

}  // namespace leverink
