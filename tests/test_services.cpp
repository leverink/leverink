#include <doctest/doctest.h>

#include <cctype>
#include <chrono>
#include <functional>
#include <memory>
#include <string>

#include "leverink/http/api_server.hpp"
#include "test_util.hpp"

using namespace leverink;
using nlohmann::json;

namespace {

Decimal D(const char* s) { return Decimal::must_parse(s); }

const std::string kAlice = "0x" + std::string(40, 'a');
const std::string kBob = "0x" + std::string(40, 'b');
const std::string kCarol = "0x" + std::string(40, 'c');

constexpr std::int64_t kHour = 60 * 60 * 1000;
constexpr std::int64_t kDay = 24 * kHour;

std::int64_t utc_ms(int y, unsigned m, unsigned d, int hour = 0) {
  using namespace std::chrono;
  const sys_days day = year(y) / month(m) / std::chrono::day(d);
  return duration_cast<milliseconds>(day.time_since_epoch()).count() + hour * kHour;
}

// All services wired to an in-memory database and a controllable clock.
struct Fixture {
  std::int64_t now = utc_ms(2026, 12, 30, 12);   // a Wednesday
  Config cfg = testutil::test_config();
  Database db{":memory:"};
  Clock clock = [this] { return now; };
  AuthService auth{db, cfg, clock};
  IngestService ingest{db, cfg, clock};
  MarketService markets{db, cfg, clock};
  LeaderboardService leaderboard{db, cfg, ingest, clock};
  ProfileService profiles{db, cfg, leaderboard, ingest, clock};
  WatchlistService watchlist{db, markets, clock};
  ReferralService referrals{db, cfg, nullptr, clock};
  RiskService risk{db, cfg, markets, nullptr, clock};

  Fixture() { migrate(db); }

  FillInput fill(const std::string& id, const std::string& trader, const char* size,
                 const char* pnl, bool close, const char* margin, std::int64_t at) {
    FillInput f;
    f.venue_fill_id = id;
    f.trader = trader;
    f.market = "BTC-PERP";
    f.side = close ? "sell" : "buy";
    f.price = D("100");
    f.size = D(size);
    f.fee = D("0.1");
    f.realized_pnl = D(pnl);
    f.is_close = close;
    if (margin) f.margin_used = D(margin);
    f.executed_at = at;
    return f;
  }

  // Alice: +10 on 10 margin this week. Bob: +45 this week, one close without
  // margin data. Carol: +1000, but 40 days ago.
  void seed_fills() {
    ingest.ingest_fills("test-indexer",
                        {fill("a1", kAlice, "1", "0", false, nullptr, now - kHour),
                         fill("a2", kAlice, "1", "10", true, "10", now - kHour / 2),
                         fill("b1", kBob, "2", "-5", true, nullptr, now - kHour / 4),
                         fill("b2", kBob, "1", "50", true, "20", now - kHour / 8),
                         fill("c1", kCarol, "1", "1000", true, "100", now - 40 * kDay)});
  }

  void set_mark(const char* market, const char* price) {
    Ticker t;
    t.market = market;
    t.mark_price = D(price);
    t.source = "test-indexer";
    markets.upsert_ticker(t);
  }
};

int status_of(const std::function<void()>& fn) {
  try {
    fn();
  } catch (const ApiError& e) {
    return e.status();
  }
  return 200;
}

}  // namespace

TEST_CASE("leaderboard windows start on calendar boundaries (UTC)") {
  const std::int64_t wed = utc_ms(2026, 12, 30, 12);
  CHECK(window_start_ms(Period::Weekly, wed) == utc_ms(2026, 12, 28));    // Monday
  CHECK(window_start_ms(Period::Monthly, wed) == utc_ms(2026, 12, 1));
  CHECK(window_start_ms(Period::AllTime, wed) == 0);
  CHECK(window_start_ms(Period::Weekly, utc_ms(2026, 12, 28)) == utc_ms(2026, 12, 28));
  CHECK(window_start_ms(Period::Weekly, utc_ms(2027, 1, 3, 23)) == utc_ms(2026, 12, 28));
}

TEST_CASE_FIXTURE(Fixture, "with no indexed data the leaderboard is empty, not fabricated") {
  const json lb = leaderboard.query({});
  CHECK(lb["total"] == 0);
  CHECK(lb["rows"].empty());
  CHECK(lb["data_status"]["complete"] == false);
}

TEST_CASE_FIXTURE(Fixture, "fill ingestion is idempotent and validated") {
  seed_fills();
  const auto again = ingest.ingest_fills(
      "test-indexer", {fill("a1", kAlice, "1", "0", false, nullptr, now - kHour),
                       fill("a3", kAlice, "1", "0", false, nullptr, now)});
  CHECK(again.inserted == 1);
  CHECK(again.duplicates == 1);

  auto bad = fill("x1", kAlice, "1", "0", false, nullptr, now);
  bad.market = "DOGE-PERP";
  CHECK(status_of([&] { ingest.ingest_fills("test-indexer", {bad}); }) == 400);
  bad = fill("x2", "not-an-address", "1", "0", false, nullptr, now);
  CHECK(status_of([&] { ingest.ingest_fills("test-indexer", {bad}); }) == 400);
  // A failed batch leaves nothing behind.
  bad = fill("x3", kAlice, "0", "0", false, nullptr, now);
  CHECK(status_of([&] {
          ingest.ingest_fills("test-indexer",
                              {fill("x4", kAlice, "1", "0", false, nullptr, now), bad});
        }) == 400);
  CHECK(leaderboard.stats_for(kAlice).trades == 3);
}

TEST_CASE_FIXTURE(Fixture, "leaderboard ranks from verified fills") {
  seed_fills();
  LeaderboardQuery q;

  SUBCASE("weekly by realized pnl") {
    const json lb = leaderboard.query(q);
    REQUIRE(lb["total"] == 2);
    CHECK(lb["rows"][0]["address"] == kBob);
    CHECK(lb["rows"][0]["rank"] == 1);
    CHECK(lb["rows"][0]["stats"]["realized_pnl"] == "45");
    CHECK(lb["rows"][0]["stats"]["win_rate_pct"] == "50");
    CHECK(lb["rows"][0]["stats"]["volume"] == "300");
    CHECK(lb["rows"][0]["stats"]["fees_paid"] == "0.2");
    CHECK(lb["rows"][1]["address"] == kAlice);
    CHECK(lb["rows"][1]["stats"]["roi_pct"] == "100");
    CHECK(lb["rows"][1]["stats"]["trades"] == 2);
    CHECK(lb["window_start"] == utc_ms(2026, 12, 28));
  }
  SUBCASE("all-time includes older fills") {
    q.period = Period::AllTime;
    const json lb = leaderboard.query(q);
    REQUIRE(lb["total"] == 3);
    CHECK(lb["rows"][0]["address"] == kCarol);
  }
  SUBCASE("ROI is never estimated: missing margin data means null and exclusion") {
    const json by_pnl = leaderboard.query(q);
    CHECK(by_pnl["rows"][0]["stats"]["roi_pct"].is_null());
    CHECK(by_pnl["rows"][0]["stats"]["roi_status"] == "incomplete_margin_data");

    q.sort = SortBy::Roi;
    const json lb = leaderboard.query(q);
    REQUIRE(lb["total"] == 1);
    CHECK(lb["rows"][0]["address"] == kAlice);
    CHECK_FALSE(lb["notes"].empty());
  }
  SUBCASE("other sort orders") {
    q.sort = SortBy::WinRate;
    CHECK(leaderboard.query(q)["rows"][0]["address"] == kAlice);
    q.sort = SortBy::Volume;
    CHECK(leaderboard.query(q)["rows"][0]["address"] == kBob);
    q.sort = SortBy::Trades;
    q.min_trades = 3;
    CHECK(leaderboard.query(q)["total"] == 0);
  }
  SUBCASE("pagination") {
    q.page_size = 1;
    q.page = 2;
    const json lb = leaderboard.query(q);
    CHECK(lb["total_pages"] == 2);
    REQUIRE(lb["rows"].size() == 1);
    CHECK(lb["rows"][0]["rank"] == 2);
    CHECK(lb["rows"][0]["address"] == kAlice);
    q.page_size = 1000;
    CHECK(status_of([&] { leaderboard.query(q); }) == 400);
  }
  SUBCASE("traders who opt out keep their rank but lose their identity") {
    profiles.update(kBob, {{"is_public", false}, {"username", "bob_trades"}});
    const json lb = leaderboard.query(q);
    CHECK(lb["rows"][0]["hidden"] == true);
    CHECK(lb["rows"][0]["address"].is_null());
    CHECK(lb["rows"][0]["identity"].is_null());
    CHECK(lb.dump().find(kBob) == std::string::npos);
    CHECK(lb.dump().find("bob_trades") == std::string::npos);
  }
  SUBCASE("backfill state is reported with the data") {
    ingest.set_sync_state("test-indexer", now, false);
    CHECK(leaderboard.query(q)["data_status"]["complete"] == false);
    ingest.set_sync_state("test-indexer", now, true);
    CHECK(leaderboard.query(q)["data_status"]["complete"] == true);
  }
}

TEST_CASE_FIXTURE(Fixture, "wallet sign-in") {
  const std::string addr = testutil::kKeyOneAddress;
  const auto key = testutil::test_key_one();

  SUBCASE("a valid signature opens a session; the challenge is single-use") {
    const Challenge c = auth.create_challenge("0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf");
    CHECK(c.message.find("leverink.test wants you to sign in") == 0);
    CHECK(c.message.find(addr) != std::string::npos);
    const std::string sig = testutil::personal_sign(key, c.message);

    const Session s = auth.verify(addr, sig);
    CHECK(s.address == addr);
    CHECK(auth.authenticate(s.token) == addr);
    CHECK(status_of([&] { auth.verify(addr, sig); }) == 401);   // replay

    auth.logout(s.token);
    CHECK_FALSE(auth.authenticate(s.token).has_value());
  }
  SUBCASE("a signature from another wallet is rejected") {
    const Challenge c = auth.create_challenge(kAlice);
    CHECK(status_of([&] { auth.verify(kAlice, testutil::personal_sign(key, c.message)); }) == 401);
  }
  SUBCASE("challenges and sessions expire") {
    const Challenge c = auth.create_challenge(addr);
    now += cfg.challenge_ttl_ms + 1;
    CHECK(status_of([&] { auth.verify(addr, testutil::personal_sign(key, c.message)); }) == 401);

    const Challenge c2 = auth.create_challenge(addr);
    const Session s = auth.verify(addr, testutil::personal_sign(key, c2.message));
    now += cfg.session_ttl_ms + 1;
    CHECK_FALSE(auth.authenticate(s.token).has_value());
  }
  SUBCASE("garbage tokens do not authenticate") {
    CHECK_FALSE(auth.authenticate("").has_value());
    CHECK_FALSE(auth.authenticate(std::string(64, 'f')).has_value());
  }
}

TEST_CASE_FIXTURE(Fixture, "stateless sign-in works without shared database state") {
  cfg.session_secret = "unit-test-session-secret-0123456789abcdef";
  const std::string addr = testutil::kKeyOneAddress;
  const auto key = testutil::test_key_one();

  const Challenge c = auth.create_challenge(addr);
  REQUIRE_FALSE(c.ticket.empty());
  const std::string sig = testutil::personal_sign(key, c.message);

  // Another instance would have none of these rows.
  db.exec("DELETE FROM auth_challenges");
  const Session s = auth.verify(addr, sig, c.message, c.ticket);
  db.exec("DELETE FROM sessions");
  CHECK(auth.authenticate(s.token) == addr);

  SUBCASE("tampering is rejected") {
    std::string forged = s.token;
    forged[forged.size() - 1] = forged.back() == 'a' ? 'b' : 'a';
    CHECK_FALSE(auth.authenticate(forged).has_value());
    // A token for another address cannot reuse this signature.
    std::string other = s.token;
    other.replace(3, 42, kAlice);
    CHECK_FALSE(auth.authenticate(other).has_value());
    CHECK(status_of([&] { auth.verify(addr, sig, c.message + " ", c.ticket); }) == 401);
    CHECK(status_of([&] { auth.verify(addr, sig, c.message, "9999999999999.deadbeef"); }) == 401);
    CHECK(status_of([&] { auth.verify(kAlice, sig, c.message, c.ticket); }) == 401);
    CHECK(status_of([&] { auth.verify(addr, sig, "", ""); }) == 401);
  }
  SUBCASE("challenges and tokens expire") {
    now += cfg.challenge_ttl_ms + 1;
    CHECK(status_of([&] { auth.verify(addr, sig, c.message, c.ticket); }) == 401);
    now += cfg.session_ttl_ms;
    CHECK_FALSE(auth.authenticate(s.token).has_value());
  }
  SUBCASE("a token signed with a different secret is rejected") {
    cfg.session_secret = "another-secret-another-secret-another-0000";
    CHECK_FALSE(auth.authenticate(s.token).has_value());
  }
}

TEST_CASE_FIXTURE(Fixture, "public profiles separate verified and self-reported data") {
  seed_fills();
  profiles.update(kAlice, {{"username", "alice_01"}, {"avatar_url", "https://cdn.test/a.png"}});

  const json p = profiles.public_profile(kAlice, std::nullopt);
  CHECK(p["profile_url"] == "https://leverink.test/trader/" + kAlice);
  CHECK(p["self_reported"]["username"] == "alice_01");
  CHECK(p["verified"]["stats"]["realized_pnl"] == "10");
  CHECK(p["verified"]["favorite_markets"][0]["market"] == "BTC-PERP");
  CHECK(p["verified"]["achievements"][0]["id"] == "first_trade");

  SUBCASE("usernames are unique (case-insensitive) and validated") {
    CHECK(status_of([&] { profiles.update(kBob, {{"username", "ALICE_01"}}); }) == 409);
    CHECK(status_of([&] { profiles.update(kBob, {{"username", "0xdeadbeef"}}); }) == 400);
    CHECK(status_of([&] { profiles.update(kBob, {{"username", "a"}}); }) == 400);
    CHECK(status_of([&] { profiles.update(kBob, {{"avatar_url", "http://x.test/a.png"}}); }) ==
          400);
    CHECK(status_of([&] { profiles.update(kBob, {{"is_admin", true}}); }) == 400);
  }
  SUBCASE("a hidden profile is visible only to its owner") {
    profiles.update(kAlice, {{"is_public", false}});
    CHECK(status_of([&] { profiles.public_profile(kAlice, std::nullopt); }) == 404);
    CHECK(status_of([&] { profiles.public_profile(kAlice, kBob); }) == 404);
    CHECK(status_of([&] { profiles.trades(kAlice, kBob, 1, 25); }) == 404);
    CHECK(profiles.public_profile(kAlice, kAlice)["is_public"] == false);
  }
  SUBCASE("trading history is paginated, newest first") {
    const json t = profiles.trades(kAlice, std::nullopt, 1, 1);
    CHECK(t["total"] == 2);
    CHECK(t["rows"][0]["fill_id"] == "a2");
  }
  SUBCASE("an address with no activity has empty verified stats") {
    const json empty = profiles.public_profile("0x" + std::string(40, 'd'), std::nullopt);
    CHECK(empty["verified"]["stats"]["trades"] == 0);
    CHECK(empty["verified"]["stats"]["win_rate_pct"].is_null());
    CHECK(empty["verified"]["achievements"].empty());
  }
}

TEST_CASE_FIXTURE(Fixture, "watchlist") {
  watchlist.add(kAlice, "BTC-PERP");
  watchlist.add(kAlice, "BTC-PERP");   // idempotent
  now += 1;
  watchlist.add(kAlice, "ETH-PERP");
  CHECK(status_of([&] { watchlist.add(kAlice, "bad symbol!"); }) == 400);

  json w = watchlist.view(kAlice);
  REQUIRE(w["favorites"].size() == 2);
  CHECK(w["favorites"][0]["symbol"] == "BTC-PERP");
  CHECK(w["favorites"][0]["trade_path"] == "/trade/BTC-PERP");
  CHECK(w["favorites"][0]["ticker"].is_null());   // no price until the indexer reports one

  set_mark("BTC-PERP", "67000.5");
  w = watchlist.view(kAlice);
  CHECK(w["favorites"][0]["ticker"]["mark_price"] == "67000.5");
  CHECK(w["favorites"][0]["ticker"]["stale"] == false);
  now += cfg.ticker_stale_after_ms + 1;
  CHECK(watchlist.view(kAlice)["favorites"][0]["ticker"]["stale"] == true);

  watchlist.remove(kAlice, "BTC-PERP");
  CHECK(watchlist.view(kAlice)["favorites"].size() == 1);
  CHECK(watchlist.view(kBob)["favorites"].empty());

  // Any well-formed symbol can be starred, including ones with no server spec.
  watchlist.add(kBob, "kPEPE-PERP");
  CHECK(watchlist.view(kBob)["favorites"][0]["symbol"] == "kPEPE-PERP");
  CHECK(watchlist.view(kBob)["favorites"][0]["ticker"].is_null());
  watchlist.remove(kBob, "kPEPE-PERP");

  watchlist.record_view(kAlice, "SOL-PERP");
  now += 1;
  watchlist.record_view(kAlice, "ETH-PERP");
  w = watchlist.view(kAlice);
  REQUIRE(w["recently_viewed"].size() == 2);
  CHECK(w["recently_viewed"][0]["symbol"] == "ETH-PERP");
  CHECK(w["recently_viewed"][0]["is_favorite"] == true);
  CHECK(w["recently_viewed"][1]["is_favorite"] == false);
}

TEST_CASE_FIXTURE(Fixture, "referrals track verified activity and never invent rewards") {
  const std::string code = referrals.ensure_code(kAlice);
  CHECK(code.size() == 8);
  CHECK(referrals.ensure_code(kAlice) == code);   // stable

  CHECK(status_of([&] { referrals.bind(kAlice, code); }) == 400);        // self
  CHECK(status_of([&] { referrals.bind(kBob, "ZZZZZZZZ"); }) == 404);    // unknown
  CHECK(status_of([&] { referrals.bind(kBob, "nope"); }) == 400);        // malformed

  // Bob traded before being referred: that activity must not count.
  ingest.ingest_fills("test-indexer", {fill("b0", kBob, "5", "0", false, nullptr, now - kHour)});
  std::string lower = code;
  for (char& c : lower) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  referrals.bind(kBob, lower);   // codes are case-insensitive
  CHECK(status_of([&] { referrals.bind(kBob, code); }) == 409);          // already bound
  CHECK(status_of([&] { referrals.bind(kAlice, referrals.ensure_code(kBob)); }) == 400);  // mutual

  ingest.ingest_fills("test-indexer", {fill("b1", kBob, "1", "0", false, nullptr, now + 5)});

  const json s = referrals.summary(kAlice);
  CHECK(s["link"] == "https://leverink.test/?ref=" + code);
  CHECK(s["referred_users"] == 1);
  CHECK(s["referral_volume"] == "100");
  CHECK(s["referral_fees_paid"] == "0.1");
  CHECK(s["rebates"]["status"] == "not_active");
  CHECK(s["rebates"]["earnings"].is_null());
  CHECK(s["rebates"]["eligible_fee_rebates"].is_null());
  CHECK(s["rebates"]["payable"].is_null());

  CHECK(referrals.summary(kBob)["referred_by"]["referrer"] == kAlice);

  const json h = referrals.history(kAlice, 1, 25);
  REQUIRE(h["rows"].size() == 1);
  CHECK(h["rows"][0]["referee"] == kBob);
  CHECK(h["rows"][0]["volume"] == "100");
  CHECK(h["rebates_status"] == "not_active");
}

TEST_CASE_FIXTURE(Fixture, "risk alerts are computed from indexed positions and live marks") {
  PositionInput pos;
  pos.market = "BTC-PERP";
  pos.direction = Direction::Long;
  pos.size = D("1");
  pos.entry_price = D("100");
  pos.margin = D("10");
  ingest.replace_positions("test-indexer", kAlice, {D("10"), D("10")}, {pos});

  auto types = [](const json& r) {
    std::string out;
    for (const auto& a : r["alerts"]) out += a["type"].get<std::string>() + ";";
    return out;
  };

  SUBCASE("no live price: nothing is evaluated, nothing is guessed") {
    const json r = risk.alerts(kAlice);
    CHECK(r["unevaluated"][0]["market"] == "BTC-PERP");
    CHECK(types(r).find("approaching_liquidation") == std::string::npos);
    CHECK(types(r).find("position_exposure") == std::string::npos);
  }
  SUBCASE("near the estimated liquidation price") {
    set_mark("BTC-PERP", "100");
    const json r = risk.alerts(kAlice);
    CHECK(r["unevaluated"].empty());
    CHECK(r["positions"][0]["liquidation_price_source"] == "estimate");
    const std::string t = types(r);
    CHECK(t.find("approaching_liquidation") != std::string::npos);   // ~9.5% away
    CHECK(t.find("high_margin_utilization") != std::string::npos);   // 100%
    CHECK(t.find("position_exposure") != std::string::npos);         // 10x
    CHECK(t.find("significant_unrealized_loss") == std::string::npos);
  }
  SUBCASE("a venue-reported liquidation price takes precedence") {
    pos.liquidation_price = D("50");
    ingest.replace_positions("test-indexer", kAlice, {D("1000"), D("10")}, {pos});
    set_mark("BTC-PERP", "96");
    const json r = risk.alerts(kAlice);
    CHECK(r["positions"][0]["liquidation_price_source"] == "venue");
    CHECK(r["alerts"].empty());
  }
  SUBCASE("large unrealized loss") {
    pos.liquidation_price = D("50");
    ingest.replace_positions("test-indexer", kAlice, {D("1000"), D("10")}, {pos});
    set_mark("BTC-PERP", "94");
    CHECK(types(risk.alerts(kAlice)).find("significant_unrealized_loss") != std::string::npos);
  }
}

TEST_CASE_FIXTURE(Fixture, "stop-loss / take-profit triggers never claim automatic protection") {
  set_mark("BTC-PERP", "100");
  TriggerInput in;
  in.market = "BTC-PERP";
  in.kind = "stop_loss";
  in.direction = Direction::Long;
  in.trigger_price = D("95");

  const json created = risk.create_trigger(kAlice, in);
  CHECK(created["trigger"]["status"] == "not_armed");
  CHECK(created["execution"]["supported"] == false);
  CHECK(created["execution"]["warning"].get<std::string>().find("NOT executed") !=
        std::string::npos);
  const std::int64_t id = created["trigger"]["id"].get<std::int64_t>();

  CHECK(status_of([&] { risk.create_trigger(kAlice, in); }) == 409);   // one active per kind
  in.trigger_price = D("105");
  in.kind = "take_profit";
  CHECK(risk.create_trigger(kAlice, in)["trigger"]["kind"] == "take_profit");

  // A long stop-loss above the mark (or a short one below it) is a mistake.
  CHECK(status_of([&] { risk.update_trigger(kAlice, id, D("101"), false, std::nullopt); }) == 400);
  in.kind = "stop_loss";
  in.direction = Direction::Short;
  in.market = "ETH-PERP";
  set_mark("ETH-PERP", "2000");
  in.trigger_price = D("1900");
  CHECK(status_of([&] { risk.create_trigger(kAlice, in); }) == 400);

  const json edited = risk.update_trigger(kAlice, id, D("96"), true, D("0.5"));
  CHECK(edited["trigger"]["trigger_price"] == "96");
  CHECK(edited["trigger"]["size"] == "0.5");

  CHECK(status_of([&] { risk.update_trigger(kBob, id, D("96"), false, std::nullopt); }) == 404);
  CHECK(risk.list_triggers(kAlice)["triggers"].size() == 2);

  CHECK(risk.cancel_trigger(kAlice, id)["trigger"]["status"] == "cancelled");
  CHECK(status_of([&] { risk.cancel_trigger(kAlice, id); }) == 409);
  CHECK(risk.list_triggers(kAlice)["triggers"].size() == 1);
}
