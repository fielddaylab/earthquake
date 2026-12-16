// Runtime smoke test for the OGD 1.0 logger port.
//
//   node test/ogdlog.smoke.js        (run `make bundle` first)
//
// Loads the real built bundle (src/utils/ogdlog.bundle.js) with a minimal
// browser stub, logs Earthquake's five real events exactly as
// src/scenes/gameplayScene.js does, and asserts the request the logger would
// send. No network call is made: XMLHttpRequest.send is intercepted, so this
// does not depend on the logging server being reachable.
const fs = require("fs");
const vm = require("vm");
const path = require("path");

// The game sets NO transport overrides (David's ruling 2026-12-15: games
// inherit the module default, the package is updated later), so the expected
// endpoint and schema are read out of the INSTALLED package rather than
// hard-coded here. This keeps the test correct across package versions: when
// opengamedata-log-js repoints its default, this test follows it.
const PKG_LOGCONSTS = path.join(__dirname, "..", "node_modules",
    "opengamedata-log-js", "src", "LogConsts.js");
function moduleDefaults() {
    const src = fs.readFileSync(PKG_LOGCONSTS, "utf8");
    const endpoint = /OGDLogEndpoint\s*=\s*"([^"]+)"/.exec(src);
    const schemaKey = /SchemaVersion:\s*OGDSchemaVersion\.(\w+)/.exec(src);
    const schemaVal = schemaKey &&
        new RegExp(schemaKey[1] + ':\\s*"([^"]+)"').exec(src);
    if (!endpoint || !schemaVal) {
        console.error("could not read the module defaults out of " + PKG_LOGCONSTS);
        process.exit(1);
    }
    return { endpoint: endpoint[1], schema: schemaVal[1] };
}
const DEFAULTS = moduleDefaults();
const EXPECTED_ENDPOINT = DEFAULTS.endpoint;
const EXPECTED_SCHEMA = DEFAULTS.schema;

const sent = [];

class FakeXHR {
    constructor() { this.readyState = 0; this.status = 0; this.responseText = ""; }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this.headers = Object.assign(this.headers || {}, { [k]: v }); }
    send(body) { sent.push({ method: this.method, url: this.url, headers: this.headers, body }); }
}
FakeXHR.DONE = 4;

const sandbox = {
    console, setTimeout, clearTimeout,
    XMLHttpRequest: FakeXHR,
    TextEncoder,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    performance: { now: () => 1234.5 },
    navigator: { userAgent: "node-smoke-test" },
    Date, Math, JSON, encodeURIComponent,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

const bundle = path.join(__dirname, "..", "src", "utils", "ogdlog.bundle.js");
if (!fs.existsSync(bundle)) {
    console.error("missing " + bundle + " -- run `make bundle` first");
    process.exit(1);
}
vm.runInContext(fs.readFileSync(bundle, "utf8"), sandbox);

const { OGDLogger, OGDEvents, EarthquakeEvents, makeOGDLogger } = sandbox;

let failures = 0;
function check(cond, label) {
    if (cond) { console.log("  ok   " + label); }
    else { console.log("  FAIL " + label); failures++; }
}

check(!!OGDLogger, "bundle exposes window.OGDLogger");
check(!!OGDEvents, "bundle exposes window.OGDEvents");
check(!!EarthquakeEvents, "bundle exposes window.EarthquakeEvents");
check(typeof makeOGDLogger === "function", "bundle exposes window.makeOGDLogger");

// exactly how src/scenes/gameplayScene.js constructs it
const logger = makeOGDLogger("EARTHQUAKE", "1", "1");

// --- transport settings: inherited, never set by the game ------------------
check(logger.getSchemaVersion() === EXPECTED_SCHEMA,
    "schema version is the module default \"" + EXPECTED_SCHEMA +
    "\" (the game calls no setSchemaVersion())");

// OGD 1.0 enrichment: syncLevelSegment() in gameplayScene.js sets both the
// segment and a 3-counter game_state before every event. Mirrored here.
const sync = (level, gs, nr, rc) => {
    logger.setGameSegment({ level: level });
    logger.setGameState({ gs: gs, nr: nr, rc: rc });
};

sync(2, 0, 0, 0);
logger.logEvent(EarthquakeEvents.BEGIN.id, EarthquakeEvents.BEGIN.name,
    { levelName: "L2", cityLocations: { city_0: { x: 1, y: 2 } }, correctEpicenter: { x: 3, y: 4 }, timelineLocations: [5] });
sync(2, 0, 3, 4);  // pre-guess snapshot, as log_guess_click() passes it
logger.logEvent(EarthquakeEvents.GUESS_CLICK.id, EarthquakeEvents.GUESS_CLICK.name,
    { guessNumber: 1, numRings: 3, distanceToEpicenter: 42.5 });
sync(2, 1, 1, 3);  // pre-drag snapshot, as log_drag_ring() passes it
logger.logEvent(EarthquakeEvents.DRAG_RING.id, EarthquakeEvents.DRAG_RING.name,
    { levelName: "L2", ringNumber: 1, numGuesses: 1, dragTime: 2.5, distanceFromCorrectTime: 0.8 });
sync(2, 2, 3, 4);
logger.logEvent(EarthquakeEvents.COMPLETE.id, EarthquakeEvents.COMPLETE.name,
    { levelName: "L2", numGuesses: 2, ringChanges: 4, levelTime: 61.2, numRings: 3 });
logger.logEvent(EarthquakeEvents.TUTORIAL_EXIT.id, EarthquakeEvents.TUTORIAL_EXIT.name,
    { levelName: "INTRO", levelTime: 12.0, finishedLevel: true });
logger.flush();

check(sent.length === 1, "logger produced exactly one batched request");
const req = sent[0];
const params = new URLSearchParams(req.body);
const events = JSON.parse(Buffer.from(params.get("data"), "base64").toString("utf8"));
const url = new URL(req.url);

check(req.method === "POST", "POSTs");
check(url.origin + url.pathname === EXPECTED_ENDPOINT,
    "endpoint is the module default " + EXPECTED_ENDPOINT +
    " (the game calls no setEndpoint())");
check(url.searchParams.get("game_id") === "EARTHQUAKE", "game_id=EARTHQUAKE");
check(params.get("log_version") === "1", "log_version sent as a session form field");
check(params.get("game_version") === "1", "game_version preserves the slog app version (1)");
check(params.get("session_id") && params.get("session_id").length === 17, "17-digit session_id");
check(events.length === 5, "all five events in the batch");
check(JSON.stringify(events.map(e => e.event_name)) ===
      JSON.stringify(["BEGIN", "GUESS_CLICK", "DRAG_RING", "COMPLETE", "TUTORIAL_EXIT"]),
      "event names unchanged from the simplelog era");
check(events.every(e => typeof e.event_id === "number"), "every event carries a numeric event_id");
// Pin the actual catalog codes. A mistyped OGDEvents path yields undefined
// silently, and a plausible-but-wrong code is worse than a crash: it
// mis-aligns this game against every other game in cross-game analyses.
check(JSON.stringify(events.map(e => e.event_id)) === JSON.stringify([3100, 4000, 4107, 3101, 2202]),
      "event_ids are the reserved catalog codes 3100/4000/4107/3101/2202");
check(events.every(e => "event_data" in e), "every event carries event_data (log.php rejects v1.0 events without it)");
check(events.every(e => "game_segment" in e), "game_segment carries the level");

// --- OGD 1.0 enrichment -------------------------------------------------
check(events.every(e => "game_state" in e), "every event carries game_state");
const states = events.map(e => JSON.parse(e.game_state));
check(states.every(s => Object.keys(s).join(",") === "gs,nr,rc"),
      "game_state has the same three keys on every event (gs,nr,rc), as the schema requires");
check(states.every(s => typeof s.gs === "number" && typeof s.nr === "number" && typeof s.rc === "number"),
      "game_state values are all plain scalars - no arrays, no nesting");
// GUESS_CLICK must describe the state BEFORE the guess it reports.
const guess = events.find(e => e.event_name === "GUESS_CLICK");
check(JSON.parse(guess.game_state).gs === JSON.parse(guess.event_data).guessNumber - 1,
      "GUESS_CLICK game_state.gs excludes the guess being logged");
// The level name must NOT be duplicated into game_segment: it is already in
// event_data, and duplicating it measured +5.48% for no new information.
check(events.every(e => Object.keys(JSON.parse(e.game_segment)).join(",") === "level"),
      "game_segment stays {level} only - the level name is not duplicated into it");
check(events.every(e => "session_sequence_index" in e), "session_sequence_index present");

// The wire schema_version must equal the module default too, since the game
// configures nothing. (Historical note: LogUtils.BuildOGDUrl() writes the
// constant OGDSchemaVersion.V1_0 rather than the configured value; with the
// game setting no override, configured and wire values agree either way.)
const onWire = url.searchParams.get("schema_version");
check(onWire === EXPECTED_SCHEMA,
    "schema_version=" + EXPECTED_SCHEMA + " on the query string (module default)");

console.log("\nendpoint in use (module default, not overridden): " + url.origin + url.pathname);
console.log("schema configured: " + logger.getSchemaVersion() + " / on the wire: " + onWire);

console.log(failures === 0 ? "\nPASS" : "\n" + failures + " FAILURE(S)");
process.exit(failures === 0 ? 0 : 1);
