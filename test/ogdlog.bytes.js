// OGD 1.0 enrichment measurement for Earthquake.
//
//   node test/ogdlog.bytes.js            (run `make bundle` first)
//
// Measures MEAN BYTES PER EVENT ON THE WIRE, baseline vs enriched, by driving a
// representative Earthquake session through the REAL built bundle
// (src/utils/ogdlog.bundle.js) with a fake XMLHttpRequest and summing the
// actual POST bodies the logger produces. Nothing here is estimated: every
// number printed is the byte length of request bodies log.php would receive.
//
// Percentage = (enriched - baseline) / baseline * 100.
//
// The per-field table is a DIFFERENTIAL CAPTURE: each field is measured by
// re-running the whole session with that field removed and diffing the totals.
// That is why it accounts for base64 expansion (4/3) and the urlencoding of the
// `data=` payload, which hand-counting the raw JSON would miss.
//
// Wire shape of opengamedata-log-js 3.0.0-rc1, verified by reading
// node_modules/opengamedata-log-js/src/{OGDLogger,LogUtils}.js:
//   * game_state and game_segment are serialised INTO EACH EVENT, then the
//     whole batch is JSON'd, base64'd and urlencoded into the `data=` field.
//   * log_version, game_version, source_version, session_id, platform,
//     player_history, game_configuration, condition, player_id and instance_id
//     are session form fields written ONCE PER POST.
//   * At human pace each logEvent() flushes on its own 0ms timer, so real play
//     is ~1 event per POST and the "once per POST" fields are paid on
//     effectively every event. This harness reproduces that pacing rather than
//     logging synchronously, which would batch everything and understate the
//     per-POST cost.
//
// BASELINE NOTE: the OGD1.0 migration (PR #3) already added event_id and
// game_segment, and the package always sends platform. Those are in the
// baseline. This round measures only what is added on top.
const fs = require("fs");
const vm = require("vm");
const path = require("path");

// ---------------------------------------------------------------------------
// Representative session (also recorded on the Planka card).
//
// Derived from Earthquake's actual logging call sites, not guessed:
//   * log_level_begin fires once per guessable level, from the level setup at
//     line 2931, gated on `cur_level >= lt.LVL_GAME_GUESS_1 && cur_level <
//     lt.LVL_FREE - 1`.
//   * log_guess_click fires per committed guess (line 3028, after numGuesses++).
//   * log_drag_ring fires per completed ring drag (line 3541) and is the most
//     frequent event: the player repeatedly resizes rings to triangulate.
//   * log_level_complete fires once per solved level (line 2291).
//   * log_tutorial_exit fires once per tutorial stage, and there are four
//     (INTRO, SP, TRIANGULATE, GPS - see lines 510, 980, 1581, 1705 for the
//     completed path and 2185-2220 for the abandoned path).
// A session that works through the tutorials and solves several levels:
const SESSION = [
    { evt: "TUTORIAL_EXIT", n: 4 },
    { evt: "BEGIN", n: 5 },
    { evt: "DRAG_RING", n: 24 },
    { evt: "GUESS_CLICK", n: 9 },
    { evt: "COMPLETE", n: 5 },
];
const TOTAL_EVENTS = SESSION.reduce((a, s) => a + s.n, 0); // 47

// Level names really are this long: they come from the `lt` level-type table,
// e.g. LVL_GAME_GUESS_1 (see the cur_level_name lookup at line 2926).
const LEVEL_NAMES = ["LVL_GAME_GUESS_1", "LVL_GAME_GUESS_2", "LVL_GAME_TRIANGULATE_1",
    "LVL_GAME_TRIANGULATE_2", "LVL_GAME_GPS_1"];

// Realistic payloads, field-for-field what the real call sites pass.
const PAYLOADS = {
    BEGIN: (i) => {
        // log_level_begin builds cityLocations from the real city list
        const cityLocations = {};
        for (let c = 0; c < 5; c++) {
            cityLocations["city_" + c] = { x: 120 + c * 37, y: 88 + c * 29 };
        }
        return {
            levelName: LEVEL_NAMES[i % LEVEL_NAMES.length],
            cityLocations: cityLocations,
            correctEpicenter: { x: 241.5, y: 173.25 },
            timelineLocations: [12.4, 31.8, 47.2],
        };
    },
    GUESS_CLICK: (i) => ({
        guessNumber: i + 1, numRings: 2 + (i % 3), distanceToEpicenter: 18.3 + i * 2.7,
    }),
    DRAG_RING: (i) => ({
        levelName: LEVEL_NAMES[i % LEVEL_NAMES.length],
        ringNumber: 1 + (i % 3), numGuesses: (i / 3) | 0,
        dragTime: 1.84 + (i % 5) * 0.4, distanceFromCorrectTime: 4.21 - (i % 7) * 0.3,
    }),
    COMPLETE: (i) => ({
        levelName: LEVEL_NAMES[i % LEVEL_NAMES.length],
        numGuesses: 2 + i, ringChanges: 4 + i * 2, levelTime: 54.7 + i * 11, numRings: 3,
    }),
    TUTORIAL_EXIT: (i) => ({
        levelName: ["INTRO", "SP", "TRIANGULATE", "GPS"][i % 4],
        levelTime: 22.5 + i * 8, finishedLevel: true,
    }),
};

// ---------------------------------------------------------------------------
// Enrichment fields, each independently switchable so each one's real cost can
// be captured by difference.
const FIELDS = {
    // --- game_state: the player's progress toward the answer within the level.
    // These are exactly the variables the game already tracks (numGuesses line
    // 104, numRings line 106, numRingChanges line 107) and they are what makes
    // a GUESS_CLICK or DRAG_RING interpretable: how much work had the player
    // already done when they acted?
    gs: { scope: "state", why: "guesses committed so far in this level" },
    nr: { scope: "state", why: "seismic rings currently placed" },
    rc: { scope: "state", why: "ring adjustments made so far in this level" },
    // --- game_segment: level IDENTITY rather than index.
    // Candidate, measured because the guidance says level identity belongs in
    // game_segment - but Earthquake's names are long strings.
    nm: { scope: "segment", why: "level name (LVL_GAME_TRIANGULATE_1 etc) added to game_segment" },
};

function runSession(enabled) {
    const on = (k) => enabled.has(k);
    const sent = [];

    class FakeXHR {
        constructor() { this.readyState = 0; this.status = 0; this.responseText = ""; }
        open(method, url) { this.method = method; this.url = url; }
        setRequestHeader(k, v) { this.headers = Object.assign(this.headers || {}, { [k]: v }); }
        send(body) {
            sent.push(body);
            // OGDLogger assigns onreadystatechange AFTER send(), so the response
            // must land on a later turn or the queue never drains.
            setTimeout(() => {
                this.readyState = 4; this.status = 200; this.responseText = "ok";
                if (this.onreadystatechange) this.onreadystatechange();
            }, 0);
        }
    }
    FakeXHR.DONE = 4;

    const sandbox = {
        console, setTimeout, clearTimeout,
        XMLHttpRequest: FakeXHR,
        TextEncoder,
        btoa: (s) => Buffer.from(s, "binary").toString("base64"),
        performance: { now: () => 1234.5 },
        // a real desktop Chrome UA: platform.user_agent rides every POST
        navigator: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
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

    const { makeOGDLogger, EarthquakeEvents } = sandbox;
    const logger = makeOGDLogger("EARTHQUAKE", "1", "1");

    // Simulated game variables the enriched game_state reads from.
    let level = 0, levelName = LEVEL_NAMES[0], guesses = 0, rings = 0, ringChanges = 0;
    const tick = () => new Promise((r) => setTimeout(r, 2));

    const logOne = (name, i) => {
        if (name === "BEGIN") { level = 4 + i; levelName = LEVEL_NAMES[i % LEVEL_NAMES.length]; guesses = 0; ringChanges = 0; rings = 0; }
        // pre-event snapshots, matching what the real call sites pass:
        // numRingChanges/numGuesses are incremented before the log call runs.
        if (name === "DRAG_RING") { rings = 1 + (i % 3); ringChanges = i; }
        if (name === "GUESS_CLICK") guesses = i;
        if (name === "COMPLETE") level = 4 + i;

        const seg = { level: level };
        if (on("nm")) seg.name = levelName;
        logger.setGameSegment(seg);

        const gs = {};
        if (on("gs")) gs.gs = guesses;
        if (on("nr")) gs.nr = rings;
        if (on("rc")) gs.rc = ringChanges;
        // an empty object is truthy and WOULD be serialised, so only set a real one
        if (Object.keys(gs).length > 0) logger.setGameState(gs);

        const e = EarthquakeEvents[name];
        logger.logEvent(e.id, e.name, PAYLOADS[name](i));
    };

    return (async () => {
        for (const step of SESSION) {
            for (let i = 0; i < step.n; i++) {
                logOne(step.evt, i);
                await tick(); // human pacing: one flush per event
            }
        }
        logger.flush();
        await tick(); await tick();
        return {
            posts: sent.length,
            bytes: sent.reduce((a, b) => a + Buffer.byteLength(b, "utf8"), 0),
            sample: sent[sent.length - 1],
        };
    })();
}

(async () => {
    const ALL = Object.keys(FIELDS);

    console.log("Earthquake (EARTHQUAKE) - OGD 1.0 enrichment, bytes on the wire");
    console.log("CAPTURED from the real built bundle via a fake XMLHttpRequest.\n");
    console.log("representative session: " + SESSION.map(s => s.n + " " + s.evt).join(", ")
        + "   (" + TOTAL_EVENTS + " events)\n");

    const base = await runSession(new Set());
    const full = await runSession(new Set(ALL));

    // Differential capture: drop one field, re-run the whole session, diff.
    const costs = [];
    for (const k of ALL) {
        const without = await runSession(new Set(ALL.filter((x) => x !== k)));
        costs.push({ k, bytes: full.bytes - without.bytes, ...FIELDS[k] });
    }

    const report = (label, r) => {
        const d = r.bytes - base.bytes;
        const pct = (d / base.bytes) * 100;
        console.log("  " + label.padEnd(26)
            + String(r.bytes).padStart(6) + " B  "
            + (r.bytes / TOTAL_EVENTS).toFixed(1).padStart(7) + " B/event  "
            + (d === 0 ? "     -" : ("+" + d).padStart(6)) + "  "
            + (d === 0 ? "       -" : ((pct >= 0 ? "+" : "") + pct.toFixed(2) + " %").padStart(8)));
        return pct;
    };

    console.log("                              total   mean/event    delta        pct");
    report("baseline (OGD1.0 head)", base);
    const fullPct = report("enriched (all candidates)", full);

    console.log("\nper-field contribution (differential capture - field removed, session re-run):");
    for (const c of costs.sort((a, b) => b.bytes - a.bytes)) {
        console.log("  " + (c.k + " (" + c.scope + ")").padEnd(18)
            + String(c.bytes).padStart(5) + " B  "
            + ((c.bytes / base.bytes) * 100).toFixed(2).padStart(5) + " %   " + c.why);
    }

    // Whichever game_state fields survive still pay for the shared wrapper (the
    // "game_state":"{...}" key, braces, and the escaping of JSON-inside-JSON),
    // so the marginal costs above do not sum to the total. Measure the
    // remainder rather than leaving it unexplained.
    const marginalSum = costs.reduce((a, c) => a + c.bytes, 0);
    const wrapper = (full.bytes - base.bytes) - marginalSum;
    console.log("  " + "game_state wrapper".padEnd(18)
        + String(wrapper).padStart(5) + " B  "
        + ((wrapper / base.bytes) * 100).toFixed(2).padStart(5)
        + " %   shared cost of the key+braces+JSON-in-JSON escaping, paid once per event");
    console.log("  " + "".padEnd(18) + String(marginalSum + wrapper).padStart(5) + " B  "
        + (((marginalSum + wrapper) / base.bytes) * 100).toFixed(2).padStart(5) + " %   = total delta");

    // The SHIPPED plan: game_state only. The level-name addition to
    // game_segment is reported above but not shipped - see the card.
    const SHIPPED = ALL.filter((x) => x !== "nm");
    const ship = await runSession(new Set(SHIPPED));
    console.log("");
    const shipPct = report("enriched (SHIPPED)", ship);

    console.log("\n20% GATE  (threshold: <20%)");
    console.log("  rev 1  game_state + level name in game_segment : +"
        + fullPct.toFixed(2) + " %  -> " + (fullPct < 20 ? "PASS" : "FAIL"));
    console.log("  rev 2  game_state only  [SHIPPED]              : +"
        + shipPct.toFixed(2) + " %  -> " + (shipPct < 20 ? "PASS" : "FAIL"));

    console.log("\nlast enriched POST body (truncated):\n  " + ship.sample.slice(0, 200) + " ...");

    fs.writeFileSync(path.join(__dirname, "bytes.json"), JSON.stringify({
        game: "EARTHQUAKE",
        measured: "captured POST bodies from the real built bundle",
        session: SESSION, events: TOTAL_EVENTS,
        baseline: { bytes: base.bytes, posts: base.posts, bytes_per_event: +(base.bytes / TOTAL_EVENTS).toFixed(2) },
        enriched_rev1_all_candidates: { bytes: full.bytes, posts: full.posts, bytes_per_event: +(full.bytes / TOTAL_EVENTS).toFixed(2), delta_pct: +fullPct.toFixed(2), shipped: false },
        enriched_rev2_shipped: { bytes: ship.bytes, posts: ship.posts, bytes_per_event: +(ship.bytes / TOTAL_EVENTS).toFixed(2), delta_pct: +shipPct.toFixed(2), shipped: true, fields: SHIPPED },
        per_field: costs.map((c) => ({ field: c.k, scope: c.scope, bytes: c.bytes, pct: +((c.bytes / base.bytes) * 100).toFixed(2) })),
        passes_20pct_gate: shipPct < 20,
    }, null, 2) + "\n");
    console.log("\nwrote test/bytes.json");

    process.exit(shipPct < 20 ? 0 : 1);
})();
