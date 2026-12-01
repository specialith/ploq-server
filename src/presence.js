// What a cursor or selection message may carry on to the other people in a room.
//
// The apps replay a cursor's path with its timing and draw selection boxes where they are told
// to, so values no app would send are stopped here, for every app version: a path point timed
// far ahead (apps would keep everything queued behind it in memory), boxes far outside any page,
// and keys the apps don't use.
//
// Since the app after 1.0.10, spots also travel tied to the music, so they land right whatever
// view mode (page / continuous) each person is in: an anchor is [tick, staff, x, y] (a chord/rest
// column's tick, a staff, how far along to the next column and below the staff's top line; tick -1 =
// no music near: staff is then a page, x and y a spot on it). Cursors add `anchors` (one per path
// point), selections `range` or `boxes`.

const MAX_COORD = 1e6;         // page units; a page is a few thousand across
const MAX_PAGE = 100000;
const MAX_PATH_POINTS = 64;    // the app sends about 16 points per half-second batch...
const MAX_PATH_MS = 2000;      // ...each timed from the start of that batch
const MAX_OUTLINES = 300;      // as many boxes as the app sends, and draws
const MAX_COLOR = 16;
const MAX_TICK = 1e9;          // far past any real score (480 ticks a quarter note)
const MAX_STAFF = 100000;      // a staff, or a page index (tick -1)

const coord = (v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_COORD;
const size = (v) => coord(v) && v >= 0;
const pageIndex = (v) => Number.isInteger(v) && v >= 0 && v <= MAX_PAGE;

//! [x, y, ms since the batch started, ...]: whole triples, on a page, times in order.
function pathOk(path) {
    if (!Array.isArray(path) || path.length % 3 !== 0 || path.length > MAX_PATH_POINTS * 3) {
        return false;
    }
    let last = 0;
    for (let i = 0; i < path.length; i += 3) {
        const at = path[i + 2];
        if (!coord(path[i]) || !coord(path[i + 1]) || typeof at !== "number" || !(at >= last) || at > MAX_PATH_MS) {
            return false;
        }
        last = at;
    }
    return true;
}

const wholeIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

//! [tick, staff, dx, dy] at `at` in `list`.
const anchorOk = (list, at) => wholeIn(list[at], -1, MAX_TICK) && wholeIn(list[at + 1], 0, MAX_STAFF)
    && coord(list[at + 2]) && coord(list[at + 3]);

//! One anchor per path point: 4 values for every 3 in the path.
function anchorsOk(anchors, path) {
    if (!Array.isArray(anchors) || anchors.length !== (path.length / 3) * 4) {
        return false;
    }
    for (let i = 0; i < anchors.length; i += 4) {
        if (!anchorOk(anchors, i)) {
            return false;
        }
    }
    return true;
}

//! [startTick, endTick, staffStart, staffEnd]: a range selection, ends after starts.
const rangeOk = (r) => Array.isArray(r) && r.length === 4 && wholeIn(r[0], 0, MAX_TICK) && wholeIn(r[1], 0, MAX_TICK)
    && wholeIn(r[2], 0, MAX_STAFF) && wholeIn(r[3], 0, MAX_STAFF) && r[1] > r[0] && r[3] > r[2];

//! [tick, staff, dx, dy, width, height]: a selected item's box, its top-left corner anchored.
const boxOk = (b) => Array.isArray(b) && b.length === 6 && anchorOk(b, 0) && size(b[4]) && size(b[5]);

//! [page, x, y, width, height]
const outlineOk = (o) => Array.isArray(o) && o.length === 5 && pageIndex(o[0]) && coord(o[1]) && coord(o[2]) && size(o[3]) && size(o[4]);

//! The message to pass on (without `from` and `name`, which the room sets), or null to drop it.
export function cleanPresence(msg) {
    const color = typeof msg.color === "string" && msg.color.length <= MAX_COLOR ? { color: msg.color } : {};
    if (msg.type === "cursor") {
        if (msg.hidden === true) {
            return { type: "cursor", hidden: true };
        }
        if (!pageIndex(msg.page) || !coord(msg.x) || !coord(msg.y)) {
            return null;
        }
        // Without a usable path the apps show the cursor where it ended (as for apps that send none).
        if (!pathOk(msg.path)) {
            return { type: "cursor", page: msg.page, x: msg.x, y: msg.y, ...color };
        }
        const anchors = anchorsOk(msg.anchors, msg.path) ? { anchors: msg.anchors } : {};
        return { type: "cursor", page: msg.page, x: msg.x, y: msg.y, ...color, path: msg.path, ...anchors };
    }
    if (msg.type === "selection") {
        if (!Array.isArray(msg.outlines)) {
            return null;
        }
        const outlines = [];
        for (const o of msg.outlines) {
            if (outlines.length >= MAX_OUTLINES) {
                break;
            }
            if (outlineOk(o)) {
                outlines.push(o);
            }
        }
        if (rangeOk(msg.range)) {
            return { type: "selection", ...color, outlines, range: msg.range };
        }
        if (Array.isArray(msg.boxes)) {
            const boxes = msg.boxes.filter(boxOk).slice(0, MAX_OUTLINES);
            return { type: "selection", ...color, outlines, boxes };
        }
        return { type: "selection", ...color, outlines };
    }
    return null;
}
