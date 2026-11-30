// What an edit's XML may contain before the room numbers, stores and passes it on.
//
// An edit is a measure copy in MuseScore's clipboard format (<StaffList>), pasted into every other
// member's score. The apps check it again, and only they can check everything (they know the score);
// this catches what crashes or escapes in apps already out there (1.0.10 and older), for every room:
//   - numbers the paste code divides by: len="1/0", <fractions>1/0</fractions>, a tuplet ratio of 0...
//     (an integer divide by zero on x86 crashed every collaborator, and the room replayed the edit to
//     everyone who opened the score, so it stayed unopenable), and mixes of denominators so large the
//     paste code's arithmetic overflows;
//   - a <StaffList> that isn't exactly the message's own range (len="1920" is 1920 whole notes to the
//     paste code: it cleared and appended that many measures), voice offsets outside it;
//   - positions outside the staves the message claims: voice ids and <voice> texts, <location> moves,
//     <track>/<track2>, <Staff id>, measure repeats of other than 1, 2 or 4 measures;
//   - numbers with spaces (" 1" is 0 to the paste code), duplicate attributes, unclosed tags, a DOCTYPE
//     (entities) or CDATA: no app writes those.
// Everything refused here the apps refuse too (only stricter, and only for XML no app writes), so no
// real edit is lost. Keep this cheap and linear: one pass over the tags it looks at, for edits of up to
// ~1.8 MB, whatever the input (a quadratic scan let one message stall the relay or the room).

const VOICES = 4;
const TICKS_PER_WHOLE = 1920;
const MAX_DENOMINATOR = 1 << 20;        // as the app; real edits stay far below
const MAX_COMMON_DENOMINATOR = 2 ** 31; // of all of them together (as the app; real mixes of 7-, 11-, 13-
                                         // and 17-tuplets reach about 2^25)
const MAX_TUPLET_NESTING = 3;           // tuplets inside tuplets multiply their denominators (as the app)
const MAX_NESTED_TUPLET_DENOMINATOR = 2 ** 24;
const MAX_TUPLET = 9999;
const MAX_STAFF_MOVE = 31;

const INT = /^-?\d{1,10}$/;
const FRACTION = /^(-?\d{1,10})\/(-?\d{1,10})$/;
const inInt = (v) => v >= -2147483648 && v <= 2147483647;

//! A whole number in int range, written as digits only (no spaces), or null.
function strictInt(s) {
    const v = typeof s === "string" && INT.test(s) ? Number(s) : NaN;
    return inInt(v) ? v : null;
}

//! "n/d" or plain ticks, as the paste code reads it, with d above 0, or null.
//! Returned as { n, d } (plain ticks become { n: ticks, d: 1920 }).
export function strictFraction(s) {
    if (typeof s !== "string") {
        return null;
    }
    const m = FRACTION.exec(s);
    if (!m) {
        const t = strictInt(s);
        return t === null ? null : { n: t, d: TICKS_PER_WHOLE };
    }
    const n = Number(m[1]);
    const d = Number(m[2]);
    return inInt(n) && d > 0 && d <= MAX_DENOMINATOR ? { n, d } : null;
}

//! StaffList attributes: the paste code reads them with Fraction::fromString, where a plain number is
//! whole notes, so only the "n/d" form the copy code writes is accepted.
const strictRatio = (s) => (typeof s === "string" && s.includes("/") ? strictFraction(s) : null);

//! MuseScore's Fraction::ticks() (1920 ticks per whole note, rounded the same way).
export function fractionTicks({ n, d }) {
    if (n === -1 && d === 1) {
        return -1;
    }
    const sgn = n < 0 ? -1 : 1;
    return sgn * Math.trunc((sgn * n * TICKS_PER_WHOLE + Math.trunc(d / 2)) / d);
}

//! Exactly this many ticks (not after rounding: "1000001/1000000" is not one whole note).
const isTicks = ({ n, d }, ticks) => n * TICKS_PER_WHOLE === ticks * d;

const gcd = (a, b) => { while (b) { [a, b] = [b, a % b]; } return a; };

const isNameChar = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45 || c === 46 || c === 58;
const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 13;

//! The attributes of a start tag (the text between its name and its end), or null if they aren't
//! well-formed or one is repeated (the XML readers differ on which copy wins). Linear.
function attrs(s) {
    const out = {};
    let i = 0;
    const n = s.length;
    for (;;) {
        while (i < n && isSpace(s.charCodeAt(i))) {
            i++;
        }
        if (i >= n || (s.charCodeAt(i) === 47 /* / */ && i === n - 1)) {
            return out;
        }
        const start = i;
        while (i < n && isNameChar(s.charCodeAt(i))) {
            i++;
        }
        if (i === start) {
            return null;
        }
        const name = s.slice(start, i);
        while (i < n && isSpace(s.charCodeAt(i))) {
            i++;
        }
        if (s.charCodeAt(i) !== 61 /* = */) {
            return null;
        }
        i++;
        while (i < n && isSpace(s.charCodeAt(i))) {
            i++;
        }
        const q = s[i];
        if (q !== "\"" && q !== "'") {
            return null;
        }
        const end = s.indexOf(q, i + 1);
        if (end < 0 || Object.hasOwn(out, name)) {
            return null;
        }
        out[name] = s.slice(i + 1, end);
        i = end + 1;
    }
}

// The tags looked at (the rest, notes, articulations, text..., is skipped over). The name must end there;
// the rest of the tag is read by hand, quote-aware, so nothing in it can make this slow.
const TAG = new RegExp(
    "<(/?)(StaffList|Staff|voiceOffset|voice|location|prev|next|staves|voices|fractions|measures|grace|notes|"
    + "track2|track|staffMove|normalNotes|actualNotes|MeasureRepeat|subtype|Tuplet|endTuplet|duration|ticks_f|ticks|tick|move|"
    + "timesigNominal|timesigActual|timesig)(?=[\\s/>])",
    "g");
const FRACTION_TAGS = new Set(["fractions", "duration", "ticks_f", "ticks", "tick", "move", "timesig", "timesigNominal", "timesigActual"]);
const LOCATION_PARTS = new Set(["staves", "voices", "fractions", "measures", "grace", "notes"]);

//! Where the tag whose name ends at `from` ends (the index of its ">"), or -1. Quotes may hold ">".
function tagEnd(xml, from) {
    let quote = 0;
    for (let i = from; i < xml.length; i++) {
        const c = xml.charCodeAt(i);
        if (quote) {
            if (c === quote) {
                quote = 0;
            }
        } else if (c === 34 || c === 39) {
            quote = c;
        } else if (c === 62 /* > */) {
            return i;
        } else if (c === 60 /* < */) {
            return -1; // no "<" inside a tag
        }
    }
    return -1;
}

//! Why the room must refuse this edit, or null if it may go on.
export function editProblem(msg) {
    const xml = msg.xml;
    if (typeof xml !== "string") {
        return "no XML";
    }
    if (/<!DOCTYPE|<!ENTITY|<!\[CDATA\[/i.test(xml)) {
        return "DOCTYPE or CDATA";
    }
    const range = [msg.tickFrom, msg.tickTo, msg.staffFrom, msg.staffTo].every(Number.isInteger)
        ? { tickFrom: msg.tickFrom, tickTo: msg.tickTo, staffFrom: msg.staffFrom, staffTo: msg.staffTo } : null;

    let staffLists = 0;
    let staff = -1;          // the <Staff id> we're in
    let voice = 0;           // where the paste is, as <location>s directly in a <Staff> move it
    let inVoiceOffset = false;
    let inMeasureRepeat = false;
    let inTuplet = false;    // inside a <Tuplet> element (its ratio); it opens when the element ends
    let tupletActual = 1;
    const tuplets = [];      // the open tuplets' denominators: 1920 times their and the outer ones' actualNotes
    let endpoint = 0;        // inside a line's <prev>/<next>
    let loc = null;          // the <location> being read: { top, dStaff, dVoice }
    let common = TICKS_PER_WHOLE; // common denominator of every fraction read
    const addDenominator = (d) => {
        common = common / gcd(common, d) * d;
        return common <= MAX_COMMON_DENOMINATOR;
    };
    TAG.lastIndex = 0;
    for (let m; (m = TAG.exec(xml));) {
        const [, close, name] = m;
        const end = tagEnd(xml, TAG.lastIndex);
        if (end < 0) {
            return `an unclosed <${close}${name}> tag`;
        }
        const rest = xml.slice(TAG.lastIndex, end);
        TAG.lastIndex = end + 1;
        const selfClosing = rest.endsWith("/");
        if (close) {
            if (name === "voiceOffset") {
                inVoiceOffset = false;
            } else if (name === "MeasureRepeat") {
                inMeasureRepeat = false;
            } else if (name === "Tuplet" && inTuplet) {
                inTuplet = false;
                tuplets.push((tuplets.length ? tuplets[tuplets.length - 1] : TICKS_PER_WHOLE) * tupletActual);
                tupletActual = 1;
                if (tuplets.length > MAX_TUPLET_NESTING || tuplets[tuplets.length - 1] > MAX_NESTED_TUPLET_DENOMINATOR) {
                    return "tuplets nested too deep";
                }
            } else if (name === "prev" || name === "next") {
                endpoint = Math.max(0, endpoint - 1);
            } else if (name === "location" && loc) {
                const v = voice + loc.dVoice;
                if (v < 0 || v >= VOICES) {
                    return "a location outside the voices";
                }
                if (loc.top) {
                    if (loc.dStaff !== 0) {
                        return "a location leaving its staff";
                    }
                    voice = v;
                } else if (range && (staff + loc.dStaff < range.staffFrom || staff + loc.dStaff >= range.staffTo)) {
                    return "a line ending outside the staves";
                }
                loc = null;
            }
            continue;
        }
        // Attributes only where they matter (most tags matched have none): this runs for every tag looked at.
        const a = (name === "StaffList" || name === "Staff" || name === "voice" || FRACTION_TAGS.has(name)) && rest.includes("=")
            ? attrs(rest) : {};
        if (a === null) {
            return `bad attributes on <${name}>`;
        }
        // The element's text: up to the next tag, which must be its own end tag (no children).
        const text = () => {
            if (selfClosing) {
                return "";
            }
            const stop = xml.indexOf("<", TAG.lastIndex);
            if (stop < 0 || xml.charCodeAt(stop + 1) !== 47 /* / */ || !xml.startsWith(name, stop + 2)
                || xml.charCodeAt(stop + 2 + name.length) !== 62 /* > */) {
                return null;
            }
            return xml.slice(TAG.lastIndex, stop);
        };
        switch (name) {
        case "StaffList": {
            if (++staffLists > 1) {
                return "more than one StaffList";
            }
            const f = {};
            for (const k of ["tick", "len", "timeStretch"]) {
                if (k in a && !(f[k] = strictRatio(a[k]))) {
                    return `StaffList ${k}="${String(a[k]).slice(0, 20)}"`;
                }
            }
            if (f.timeStretch && (f.timeStretch.n <= 0 || !addDenominator(f.timeStretch.d))) {
                return "StaffList timeStretch";
            }
            for (const k of ["staff", "staves"]) {
                if (k in a && strictInt(a[k]) === null) {
                    return `StaffList ${k}`;
                }
            }
            if (range && (("staff" in a && strictInt(a.staff) !== range.staffFrom)
                          || ("staves" in a && strictInt(a.staves) !== range.staffTo - range.staffFrom)
                          || (f.len && !isTicks(f.len, range.tickTo - range.tickFrom))
                          || (f.tick && !isTicks(f.tick, range.tickFrom)))) {
                return "StaffList doesn't match the edit's range";
            }
            break;
        }
        case "Staff":
            staff = strictInt(a.id);
            if (staff === null || (range && (staff < range.staffFrom || staff >= range.staffTo))) {
                return "a Staff outside the edit's staves";
            }
            voice = 0;
            tuplets.length = 0;
            break;
        case "Tuplet":
            inTuplet = !selfClosing;
            break;
        case "endTuplet":
            tuplets.pop();
            break;
        case "voiceOffset":
            inVoiceOffset = !selfClosing;
            break;
        case "MeasureRepeat":
            inMeasureRepeat = !selfClosing;
            break;
        case "subtype":
            if (inMeasureRepeat && !["1", "2", "4"].includes(text())) {
                return "a measure repeat of other than 1, 2 or 4 measures";
            }
            break;
        case "voice": {
            const t = text();
            if (inVoiceOffset) {
                const id = strictInt(a.id);
                const offset = strictInt(t);
                if (id === null || id < 0 || id >= VOICES || offset === null
                    || (range && (offset < 0 || offset > range.tickTo - range.tickFrom))) {
                    return "a voiceOffset voice id outside 0-3 or offset outside the edit";
                }
            } else {
                const v = strictInt(t);
                if (v === null || v < 0 || v >= VOICES) {
                    return "a voice outside 0-3";
                }
            }
            break;
        }
        case "prev":
        case "next":
            if (!selfClosing) {
                endpoint++;
            }
            break;
        case "location":
            loc = selfClosing ? null : { top: endpoint === 0, dStaff: 0, dVoice: 0 };
            break;
        case "track":
        case "track2": {
            const t = strictInt(text());
            if (t === null) {
                return `a ${name} that isn't a number`;
            }
            if (name === "track" && staff >= 0 && (t < staff * VOICES || t >= (staff + 1) * VOICES)) {
                return "a track outside its staff";
            }
            if (name === "track2" && range && (t < range.staffFrom * VOICES || t >= range.staffTo * VOICES)) {
                return "a track2 outside the edit's staves";
            }
            break;
        }
        case "staffMove": {
            const v = strictInt(text());
            if (v === null || Math.abs(v) > MAX_STAFF_MOVE || (staff >= 0 && staff + v < 0)) {
                return "a staffMove outside the score";
            }
            break;
        }
        case "normalNotes":
        case "actualNotes": {
            const v = strictInt(text());
            if (v === null || v < 1 || v > MAX_TUPLET) {
                return `a tuplet ${name} of ${String(text()).slice(0, 12)}`;
            }
            if (name === "actualNotes" && inTuplet) {
                tupletActual = v;
            }
            break;
        }
        default:
            if (loc && LOCATION_PARTS.has(name)) {
                const t = text();
                const v = name === "fractions" ? strictFraction(t ?? "") : strictInt(t);
                if (v === null || (name === "fractions" && !addDenominator(v.d))) {
                    return `a location ${name} of ${String(t).slice(0, 20)}`;
                }
                if (name === "staves") {
                    loc.dStaff = v;
                } else if (name === "voices") {
                    loc.dVoice = v;
                }
            } else if (FRACTION_TAGS.has(name)) {
                // Read as a fraction by the paste code (XmlReader::readFraction): text, or the old z="" n="".
                if (("z" in a && strictInt(a.z) === null)
                    || ("n" in a && (strictInt(a.n) === null || strictInt(a.n) <= 0 || strictInt(a.n) > MAX_DENOMINATOR))) {
                    return `a ${name} with a bad z/n`;
                }
                const t = text();
                if (t === null) {
                    return `a ${name} that isn't a number`;
                }
                const f = t ? strictFraction(t) : { n: strictInt(a.z ?? "0") ?? 0, d: strictInt(a.n ?? "1") ?? 1 };
                if (!f || !addDenominator(f.d)) {
                    return `a ${name} of ${t.slice(0, 20)}`;
                }
                if (name === "duration" && f.n <= 0) {
                    return "a chord or rest with no length";
                }
            }
            break;
        }
    }
    return null;
}
