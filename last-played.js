// Keeps the last good "last played" match for each team, so the site can keep
// showing it (marked as stale) when FotMob fails or returns bad data.
const { formatDisplayDateTime } = require("./lib/display-time");

function createLastPlayed({
  fetchRecentResults,
  getLiveMatch,
  store,
  onNewMatch = () => {},
  refreshMs = 5 * 60 * 1000,
  log = console,
  now = Date.now,
}) {
  // Allow one missed check before calling the saved match stale.
  const staleAfterMs = refreshMs * 2 + 60_000;
  const states = new Map();
  const inFlight = new Map();

  async function loadState(team) {
    const known = states.get(team);
    if (known?.loaded) return known;

    let saved = null;
    let loaded = true;
    try {
      saved = await store.getLastPlayed(team);
    } catch (err) {
      loaded = false;
      log.warn(`[last-played] ${team}: could not read saved match: ${err.message}`);
    }

    // Another call may have filled this in while we were reading.
    const current = states.get(team) || { payload: null, checkedAt: 0, failed: false };
    if (saved && saved.checkedAt > current.checkedAt) {
      current.payload = saved.payload;
      current.checkedAt = saved.checkedAt;
    }
    current.loaded = loaded;
    states.set(team, current);
    return current;
  }

  // Throws when a response must not replace the saved match.
  function validate(fixture, match, saved) {
    if (!fixture) throw new Error("no played match in FotMob results");

    const kickoff = Date.parse(fixture.kickoff);
    if (!/^\d+$/.test(fixture.id) || !(kickoff <= now())) {
      throw new Error(`unexpected fixture (id ${fixture.id}, kickoff ${fixture.kickoff})`);
    }
    if ([fixture.home, fixture.away].includes("TBD")) {
      throw new Error(`fixture ${fixture.id} is missing team names`);
    }
    if (saved && saved.matchId !== fixture.id && kickoff < Date.parse(saved.fixture.kickoff)) {
      throw new Error(`fixture ${fixture.id} is older than saved match ${saved.matchId}`);
    }
    if (!match) return;

    if (!match.finished || match.cancelled || String(match.matchId) !== fixture.id) {
      throw new Error(`details for match ${fixture.id} are not a finished result`);
    }
    if (match.home === "Home" || match.away === "Away") {
      throw new Error(`details for match ${fixture.id} are missing team names`);
    }
    if (saved?.matchId === fixture.id && saved.match.events.length && !match.events.length) {
      throw new Error(`details for match ${fixture.id} lost their events`);
    }
  }

  async function runRefresh(team) {
    const state = await loadState(team);
    try {
      const [fixture] = await fetchRecentResults(team);
      validate(fixture, null, state.payload);
      const match = await getLiveMatch(fixture.id);
      validate(fixture, match, state.payload);

      const isNew = state.payload?.matchId !== fixture.id;
      if (state.failed) log.log(`[last-played] ${team}: FotMob check recovered`);
      state.payload = { matchId: fixture.id, fixture, match };
      state.checkedAt = now();
      state.failed = false;
      if (isNew) {
        log.log(`[last-played] ${team}: now ${fixture.home} v ${fixture.away} (${fixture.id})`);
        onNewMatch(team);
      }
    } catch (err) {
      state.failed = true;
      const since = state.checkedAt ? new Date(state.checkedAt).toISOString() : "never";
      log.warn(`[last-played] ${team}: check failed: ${err.message} (last good check: ${since})`);
      throw err;
    }

    try {
      await store.saveLastPlayed(team, state.payload, state.checkedAt);
    } catch (err) {
      log.warn(`[last-played] ${team}: could not save match: ${err.message}`);
    }
  }

  // Concurrent callers share one FotMob request per team.
  function refresh(team) {
    if (!inFlight.has(team)) {
      inFlight.set(team, runRefresh(team).finally(() => inFlight.delete(team)));
    }
    return inFlight.get(team);
  }

  async function get(team) {
    let state = await loadState(team);
    if (!state.payload) {
      await refresh(team);
      state = states.get(team);
    }
    return {
      ...state.payload,
      checkedAt: new Date(state.checkedAt).toISOString(),
      checkedAtLabel: formatDisplayDateTime(state.checkedAt),
      stale: state.failed || now() - state.checkedAt > staleAfterMs,
    };
  }

  // Checks every team now, then again after each interval.
  function start(teams) {
    const tick = async () => {
      await Promise.allSettled(teams.map(refresh)); // failures are logged in runRefresh
      setTimeout(tick, refreshMs).unref();
    };
    tick();
  }

  return { get, refresh, start };
}

module.exports = { createLastPlayed };
