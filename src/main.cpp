// leverinkd — LEVERINK ecosystem API server.
#include <atomic>
#include <chrono>
#include <csignal>
#include <cstdlib>
#include <iostream>
#include <memory>
#include <string>
#include <thread>

#include "leverink/http/api_server.hpp"

namespace {

volatile std::sig_atomic_t g_stop = 0;

void on_signal(int) { g_stop = 1; }

void usage() {
  std::cout << "Usage: leverinkd --config <file> [options]\n\n"
               "Options:\n"
               "  --config <file>          Path to the JSON configuration file (required)\n"
               "  --migrate-only           Apply database migrations and exit\n"
               "  --allow-example-specs    Start even if market specs are EXAMPLE placeholders\n"
               "                           (development only; never use in production)\n"
               "  --help                   Show this help\n\n"
               "Environment:\n"
               "  LEVERINK_INGEST_KEY      Shared secret for the /internal ingest API (>= 32 chars)\n"
               "  PORT                     Listen port (also binds 0.0.0.0); overrides the config\n"
               "  LEVERINK_HOST            Listen address; overrides the config\n"
               "  LEVERINK_DATABASE_PATH   SQLite file path; overrides the config\n"
               "  LEVERINK_ALLOW_EXAMPLE_SPECS=1   Same as --allow-example-specs\n";
}

}  // namespace

int main(int argc, char** argv) {
  using namespace leverink;

  std::string config_path;
  bool migrate_only = false;
  bool allow_example_specs = false;
  for (int i = 1; i < argc; ++i) {
    const std::string arg = argv[i];
    if (arg == "--config" && i + 1 < argc) {
      config_path = argv[++i];
    } else if (arg == "--migrate-only") {
      migrate_only = true;
    } else if (arg == "--allow-example-specs") {
      allow_example_specs = true;
    } else if (arg == "--help" || arg == "-h") {
      usage();
      return EXIT_SUCCESS;
    } else {
      std::cerr << "unknown argument: " << arg << "\n\n";
      usage();
      return EXIT_FAILURE;
    }
  }
  if (const char* e = std::getenv("LEVERINK_ALLOW_EXAMPLE_SPECS"); e && std::string(e) == "1")
    allow_example_specs = true;
  if (config_path.empty()) {
    usage();
    return EXIT_FAILURE;
  }

  try {
    const Config cfg = load_config(config_path);

    if (cfg.has_example_specs()) {
      if (!allow_example_specs) {
        std::cerr << "refusing to start: one or more market specs are EXAMPLE placeholders.\n"
                     "Replace them with the trading venue's published contract specifications "
                     "(and set spec_source), or pass --allow-example-specs for local "
                     "development.\n";
        return EXIT_FAILURE;
      }
      std::cerr << "[warn] running with EXAMPLE market specs; calculator output is not valid "
                   "for real trading decisions\n";
    }

    Database db(cfg.database_path);
    migrate(db);
    if (migrate_only) {
      std::cout << "migrations applied\n";
      return EXIT_SUCCESS;
    }

    const Clock clock = system_now_ms;
    AuthService auth(db, cfg, clock);
    IngestService ingest(db, cfg, clock);
    MarketService markets(db, cfg, clock);
    LeaderboardService leaderboard(db, cfg, ingest, clock);
    ProfileService profiles(db, cfg, leaderboard, ingest, clock);
    WatchlistService watchlist(db, markets, clock);
    // No fee-sharing mechanism exists yet, so rebates stay inactive.
    ReferralService referrals(db, cfg, std::make_shared<InactiveRebatePolicy>(), clock);
    // No execution backend is connected, so SL/TP triggers are stored but not armed.
    RiskService risk(db, cfg, markets, std::make_shared<NoExecutionBackend>(), clock);

    ApiServer server(
        Services{db, cfg, auth, ingest, markets, leaderboard, profiles, watchlist, referrals, risk});

    std::signal(SIGINT, on_signal);
    std::signal(SIGTERM, on_signal);

    // Housekeeping thread: watches for shutdown and purges expired sessions.
    std::atomic<bool> done{false};
    std::thread housekeeping([&] {
      auto last_purge = std::chrono::steady_clock::now();
      while (!done.load()) {
        if (g_stop) server.stop();  // repeated until listen() returns
        if (std::chrono::steady_clock::now() - last_purge > std::chrono::minutes(10)) {
          try {
            const auto guard = db.lock();
            auth.purge_expired();
          } catch (const std::exception& e) {
            std::cerr << "[error] session purge failed: " << e.what() << '\n';
          }
          last_purge = std::chrono::steady_clock::now();
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
      }
    });

    if (cfg.ingest_key.empty())
      std::cerr << "[warn] LEVERINK_INGEST_KEY is not set; the /internal ingest API is disabled\n";
    std::cerr << "[info] leverinkd listening on " << cfg.host << ':' << cfg.port << " ("
              << cfg.markets.size() << " markets)\n";

    const bool ok = server.listen();
    done = true;
    housekeeping.join();
    if (!ok && !g_stop) {
      std::cerr << "failed to bind " << cfg.host << ':' << cfg.port << '\n';
      return EXIT_FAILURE;
    }
    std::cerr << "[info] shut down cleanly\n";
    return EXIT_SUCCESS;
  } catch (const std::exception& e) {
    std::cerr << "fatal: " << e.what() << '\n';
    return EXIT_FAILURE;
  }
}
