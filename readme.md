# Earthquake

A Yard game about locating earthquake epicentres. Players read seismograph
timelines, size seismic rings around cities, and triangulate to guess where the
quake originated.

    make bundle   # build the OGD logger bundle (esbuild)
    make test     # logger smoke test: asserts the real wire format, no network
    make bytes    # byte budget: baseline vs enriched POST bodies
    make build    # produce dist/ for the Vault CDN
    make server   # play locally at http://localhost:8000

## Telemetry / data schema

Earthquake logs to OpenGameData through the `opengamedata-log-js` package
(`src/utils/ogdlog.entry.js`, bundled to `src/utils/ogdlog.bundle.js`). The
endpoint and schema version are inherited from the package — the game sets
neither.

Schema: **OGD 1.0**. `game_id` is `EARTHQUAKE`, app version `1`, log version `1`.

### Elements sent on every event

| Element | Source | Value |
| --- | --- | --- |
| `game_id` | package | `EARTHQUAKE` |
| `session_id` | package | 17-digit session identifier |
| `timestamp` | package | local time with UTC offset |
| `session_sequence_index` | package | 0-based counter within the session |
| `game_time` | package | seconds since the logger was constructed |
| `source_version` / `game_version` | package | `1` |
| `schema_version` | package | `1.0` |
| `log_version` | package | `1` |
| `platform` | package | `{ user_agent }` |
| `event_id` | game | standard catalog code, see below |
| `event_name` | game | unchanged from the pre-1.0 era |
| `event_data` | game | per-event fields, see below |
| `game_segment` | game | `{ level }` — the current level index |
| `game_state` | game | `{ gs, nr, rc }` — see below |

Not sent, left at the schema default: `player_id`, `instance_id`, `condition`,
`game_configuration`, `player_history`, `authoritative_timestamp`,
`private_metadata`.

### `game_state`

How much work the player had already done toward the answer, **in the instant
before the event**. This is what makes a single `GUESS_CLICK` or `DRAG_RING`
interpretable on its own. Three counters, short keys, because this object is
serialised into every event:

| Key | Meaning |
| --- | --- |
| `gs` | guesses committed so far in this level (`numGuesses`) |
| `nr` | seismic rings currently placed (`numRings`) |
| `rc` | ring adjustments made so far in this level (`numRingChanges`) |

`GUESS_CLICK` and `DRAG_RING` pass pre-event values explicitly, because the game
increments those counters before the log call runs. The event's own contribution
is in its `event_data` (`guessNumber`, `ringNumber`).

### `game_segment`

`{ "level": <int> }` — the level index. The level **name** is deliberately not
added here: every event that needs it already carries `levelName` in
`event_data`, and duplicating a string like `LVL_GAME_TRIANGULATE_1` onto every
event measured +5.51% for no new information.

### Events

Event ids are reserved codes from the OpenGameData event catalog
(`opengamedata/ogd-standards`), read from the package's generated `OGDEvents.js`.

| `event_name` | `event_id` | Catalog type | Fires when |
| --- | --- | --- | --- |
| `BEGIN` | 3100 | Segmentation → Exclusive Topological Segments → StartSegmentLevel | a guessable level starts |
| `GUESS_CLICK` | 4000 | Player Action → Universal Player Actions → SubmitResponse | the player commits a guess at the epicentre |
| `DRAG_RING` | 4107 | Player Action → Puzzle/Constructed Response → ModifyObject | the player finishes resizing a seismic ring |
| `COMPLETE` | 3101 | Segmentation → Exclusive Topological Segments → EndSegmentLevel | a level is solved |
| `TUTORIAL_EXIT` | 2202 | Dialog → Prompting/Tutorialization → ExitTutorial | the player leaves a tutorial stage |

`event_data` fields, unchanged from the pre-1.0 era:

- `BEGIN` — `levelName`, `cityLocations` (`{city_N:{x,y}}`), `correctEpicenter` (`{x,y}`), `timelineLocations`
- `GUESS_CLICK` — `guessNumber`, `numRings`, `distanceToEpicenter`
- `DRAG_RING` — `levelName`, `ringNumber`, `numGuesses`, `dragTime`, `distanceFromCorrectTime`
- `COMPLETE` — `levelName`, `numGuesses`, `ringChanges`, `levelTime`, `numRings`
- `TUTORIAL_EXIT` — `levelName`, `levelTime`, `finishedLevel`

### Data volume

`make bytes` captures real POST bodies from the built bundle and compares the
enriched build against the pre-enrichment baseline. For a representative session
of 47 events (4 `TUTORIAL_EXIT`, 5 `BEGIN`, 24 `DRAG_RING`, 9 `GUESS_CLICK`,
5 `COMPLETE`):

| | total | mean bytes/event |
| --- | --- | --- |
| baseline (`event_id` + `game_segment` only) | 32,172 B | 684.5 |
| enriched (adds `game_state`) | 34,910 B | 742.8 |

**+2,738 B, +8.51%.** The budget is under 20%, so this is implemented. CI fails
the build if the figure reaches 20%.

Adding the level name to `game_segment` was measured at a further +5.51% and
**dropped** — it duplicates `event_data.levelName`. It is still reported by
`make bytes` as a rejected candidate, so the cost stays reproducible.
