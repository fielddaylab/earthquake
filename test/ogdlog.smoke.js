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

logger.setGameSegment({ level: 2 });
logger.logEvent(EarthquakeEvents.BEGIN.id, EarthquakeEvents.BEGIN.name,
    { levelName: "L2", cityLocations: { city_0: { x: 1, y: 2 } }, correctEpicenter: { x: 3, y: 4 }, timelineLocations: [5] });
logger.logEvent(EarthquakeEvents.GUESS_CLICK.id, EarthquakeEvents.GUESS_CLICK.name,
    { guessNumber: 1, numRings: 3, distanceToEpicenter: 42.5 });
logger.logEvent(EarthquakeEvents.DRAG_RING.id, EarthquakeEvents.DRAG_RING.name,
    { levelName: "L2", ringNumber: 1, numGuesses: 1, dragTime: 2.5, distanceFromCorrectTime: 0.8 });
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
check(events.every(e => "event_data" in e), "every event carries event_data (log.php rejects v1.0 events without it)");
check(events.every(e => "game_segment" in e), "game_segment is present on every event");
check(events.every(e => "session_sequence_index" in e), "session_sequence_index present");

// --- each event's ACTUAL code, paired by position AND name -----------------
// `typeof event_id === "number"` only catches an undefined OGDEvents path. Both
// this test and src/utils/ogdlog.entry.js read the SAME EarthquakeEvents map,
// so a wrong-but-valid mapping would satisfy a type check in both places and
// ship silently. Naming the expected enum path per event breaks that agreement:
// the test now states what each event MUST be rather than echoing whatever the
// map says. The name is asserted alongside the code so a reordering fails
// loudly instead of quietly checking the wrong row.
const EXPECTED_EVENTS = [
    ["BEGIN",         OGDEvents.Segmentation.ExclusiveTopologicalSegments.StartSegmentLevel],
    ["GUESS_CLICK",   OGDEvents.PlayerAction.UniversalPlayerActions.SubmitResponse],
    ["DRAG_RING",     OGDEvents.PlayerAction.PuzzleConstructedResponse.ModifyObject],
    ["COMPLETE",      OGDEvents.Segmentation.ExclusiveTopologicalSegments.EndSegmentLevel],
    ["TUTORIAL_EXIT", OGDEvents.NarrativeCommunication.Tutorialization.ExitTutorial],
];
check(events.length === EXPECTED_EVENTS.length,
      "the batch holds exactly the " + EXPECTED_EVENTS.length + " events asserted below");
EXPECTED_EVENTS.forEach(([name, id], i) => {
    const e = events[i] || {};
    check(e.event_name === name && e.event_id === id,
          "events[" + i + "] is " + name + " carrying event_id " + id +
          " (got " + e.event_name + "/" + e.event_id + ")");
});

// --- literal pins: catch a silent upstream RENUMBERING ---------------------
// Every assertion above is expressed in enum paths, so it follows the package
// wherever it goes -- if opengamedata-log-js renumbered StartSegmentLevel, the
// game and this test would move together and nothing would fail, while every
// already-collected row in the database kept the old code. These literals are
// the only check that can see that happen. There is no documented code table in
// this repo's readme.md to assert against, so the literal lives here with the
// enum it must equal named beside it.
// Verified against opengamedata-log-js 3.0.0-rc1 (package.json dependency).
check(OGDEvents.Segmentation.ExclusiveTopologicalSegments.StartSegmentLevel === 3100,
      "package code pin: Segmentation.ExclusiveTopologicalSegments.StartSegmentLevel === 3100");
check(OGDEvents.Segmentation.ExclusiveTopologicalSegments.EndSegmentLevel === 3101,
      "package code pin: Segmentation.ExclusiveTopologicalSegments.EndSegmentLevel === 3101");
check(OGDEvents.PlayerAction.UniversalPlayerActions.SubmitResponse === 4000,
      "package code pin: PlayerAction.UniversalPlayerActions.SubmitResponse === 4000");
check(OGDEvents.PlayerAction.PuzzleConstructedResponse.ModifyObject === 4107,
      "package code pin: PlayerAction.PuzzleConstructedResponse.ModifyObject === 4107");
check(OGDEvents.NarrativeCommunication.Tutorialization.ExitTutorial === 2202,
      "package code pin: NarrativeCommunication.Tutorialization.ExitTutorial === 2202");

// --- payload VALUES, not just presence -------------------------------------
// The package serialises event_data and game_segment to JSON strings on the
// wire, so parse them back before inspecting. These assert the exact values
// this test passed in above: presence alone would pass even if the adapter
// dropped or rewrote the payload.
const dataOf = (e) => typeof e.event_data === "string" ? JSON.parse(e.event_data) : (e.event_data || {});
const segOf = (e) => typeof e.game_segment === "string" ? JSON.parse(e.game_segment) : (e.game_segment || {});

check(events.every(e => segOf(e).level === 2),
      "game_segment carries level 2 -- the level set via setGameSegment({level: 2})");

const begin = dataOf(events[0]);
check(begin.levelName === "L2" && begin.cityLocations.city_0.x === 1 &&
      begin.correctEpicenter.x === 3 && begin.correctEpicenter.y === 4 &&
      begin.timelineLocations[0] === 5,
      "BEGIN event_data round-trips levelName=L2, the nested cityLocations and correctEpicenter");

const guess = dataOf(events[1]);
check(guess.guessNumber === 1 && guess.numRings === 3 && guess.distanceToEpicenter === 42.5,
      "GUESS_CLICK event_data round-trips guessNumber=1, numRings=3, distanceToEpicenter=42.5");

const drag = dataOf(events[2]);
check(drag.ringNumber === 1 && drag.numGuesses === 1 && drag.dragTime === 2.5 &&
      drag.distanceFromCorrectTime === 0.8,
      "DRAG_RING event_data round-trips ringNumber=1, dragTime=2.5, distanceFromCorrectTime=0.8");

const complete = dataOf(events[3]);
check(complete.numGuesses === 2 && complete.ringChanges === 4 &&
      complete.levelTime === 61.2 && complete.numRings === 3,
      "COMPLETE event_data round-trips numGuesses=2, ringChanges=4, levelTime=61.2");

const tut = dataOf(events[4]);
check(tut.levelName === "INTRO" && tut.levelTime === 12.0 && tut.finishedLevel === true,
      "TUTORIAL_EXIT event_data round-trips levelName=INTRO, finishedLevel=true");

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
