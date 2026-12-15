// Entry point bundled to src/utils/ogdlog.bundle.js by `npm run build:log` (esbuild).
//
// Earthquake loads its scripts as plain <script> tags, so the ES module package
// opengamedata-log-js cannot be imported by the game directly. This entry
// bundles it to an IIFE and publishes the pieces the game uses onto window,
// replacing the hand-rolled src/utils/simplelog.js.
// The endpoint and schema version are the module's shipped defaults -- do not
// call setEndpoint() or setSchemaVersion() here. Per David's ruling of
// 2026-12-15 the game inherits whatever opengamedata-log-js publishes; the
// package itself will be updated later.
import { OGDLogger, OGDEvents } from "opengamedata-log-js";

window.OGDLogger = OGDLogger;
window.OGDEvents = OGDEvents;

/**
 * Constructs the game's logger. Transport settings are left at the module's
 * shipped defaults on purpose (see the note at the top of this file).
 * @param {string} appId
 * @param {string} appVersion
 * @param {string} logVersion
 */
window.makeOGDLogger = function (appId, appVersion, logVersion) {
    return new OGDLogger(appId, appVersion, logVersion);
};

// Event codes from the OpenGameData event standard that Earthquake's five
// existing events map onto. Names are unchanged from the simplelog era so the
// game's event semantics are identical; only the transport changed.
window.EarthquakeEvents = Object.freeze({
    // "BEGIN" - a level starts
    BEGIN: {
        id: OGDEvents.Segmentation.ExclusiveTopologicalSegments.StartSegmentLevel,
        name: "BEGIN"
    },
    // "GUESS_CLICK" - the player commits a guess at the epicenter
    GUESS_CLICK: {
        id: OGDEvents.PlayerAction.UniversalPlayerActions.SubmitResponse,
        name: "GUESS_CLICK"
    },
    // "DRAG_RING" - the player resizes/moves a seismic ring (adjusts their answer)
    DRAG_RING: {
        id: OGDEvents.PlayerAction.PuzzleConstructedResponse.ModifyObject,
        name: "DRAG_RING"
    },
    // "COMPLETE" - the level is finished
    COMPLETE: {
        id: OGDEvents.Segmentation.ExclusiveTopologicalSegments.EndSegmentLevel,
        name: "COMPLETE"
    },
    // "TUTORIAL_EXIT" - the player leaves a tutorial stage (finished or not)
    TUTORIAL_EXIT: {
        id: OGDEvents.NarrativeCommunication.Tutorialization.ExitTutorial,
        name: "TUTORIAL_EXIT"
    }
});
