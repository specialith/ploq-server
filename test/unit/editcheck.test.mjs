import test from "node:test";
import assert from "node:assert/strict";
import { editProblem, strictFraction, fractionTicks } from "../../src/editcheck.js";

// A real edit as the app sends it (Amazing Grace, measure 3, staff 1; written by Ploq's own copy code).
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<StaffList version="4.70" tick="9/4" len="9/8" staff="0" staves="1">
  <Staff id="0">
    <voiceOffset>
      <voice id="0">0</voice>
      </voiceOffset>
    <location>
      <fractions>9/4</fractions>
      </location>
    <Chord>
      <dots>1</dots>
      <durationType>quarter</durationType>
      <Lyrics>
        <ticks_f>3/8</ticks_f>
        <family>Times New Roman</family>
        <text><font face="Times New Roman"/>grace</text>
        </Lyrics>
      <Note>
        <Spanner type="Tie">
          <Tie>
            <ticks_f>3/8</ticks_f>
            </Tie>
          <next>
            <location>
              <fractions>3/8</fractions>
              </location>
            </next>
          </Spanner>
        <pitch>72</pitch>
        <tpc>14</tpc>
        </Note>
      </Chord>
    <Chord>
      <durationType>eighth</durationType>
      <Note>
        <Spanner type="Tie">
          <prev>
            <location>
              <fractions>-3/8</fractions>
              </location>
            </prev>
          </Spanner>
        <pitch>72</pitch>
        <tpc>14</tpc>
        </Note>
      </Chord>
    <Rest>
      <durationType>eighth</durationType>
      </Rest>
    <Chord>
      <dots>1</dots>
      <durationType>quarter</durationType>
      <Note>
        <pitch>69</pitch>
        <tpc>17</tpc>
        </Note>
      </Chord>
    </Staff>
  </StaffList>
`;
const edit = (xml, range = {}) => ({ type: "edit", editId: 1, tickFrom: 4320, tickTo: 6480, staffFrom: 0, staffTo: 1, xml, ...range });
const afterStaff = (add) => XML.replace(/(<Staff id="0">)/, `$1${add}`);
const rest = "<Rest><durationType>quarter</durationType></Rest>";

test("a real edit passes", () => {
    assert.equal(editProblem(edit(XML)), null);
});

test("edits from the protocol tests and old servers' callers (no attributes, other XML) pass", () => {
    for (const xml of ["<StaffList/>", "<after/>", "<small/>", "x".repeat(1000)]) {
        assert.equal(editProblem(edit(xml)), null, xml.slice(0, 20));
    }
});

test("Fraction::ticks() rounding", () => {
    assert.equal(fractionTicks(strictFraction("9/8")), 2160);
    assert.equal(fractionTicks(strictFraction("1/3")), 640);
    assert.equal(fractionTicks(strictFraction("-1/3")), -640);
    assert.equal(fractionTicks(strictFraction("1/7")), 274);   // 1920/7 = 274.3
    assert.equal(fractionTicks(strictFraction("480")), 480);   // plain ticks
    assert.equal(strictFraction("1/0"), null);
    assert.equal(strictFraction("1/-4"), null);
    assert.equal(strictFraction("1/x"), null);
    assert.equal(strictFraction("1&#47;2"), null);
    assert.equal(strictFraction("99999999999/1"), null);
    assert.equal(strictFraction(`1/${(1 << 20) + 1}`), null);
});

// Each of these crashed every collaborator (zero denominators: integer divide by zero on x86) or wrote
// outside the staves/voices the edit claims, in apps up to 1.0.10. Same list as mallory.mjs in ploq-app.
for (const [why, xml, range] of [
    ['StaffList len="1/0"', XML.replace(/ len="[^"]*"/, ' len="1/0"')],
    ['StaffList len="1/x"', XML.replace(/ len="[^"]*"/, ' len="1/x"')],
    ['StaffList tick="0/0"', XML.replace(/ tick="[^"]*"/, ' tick="0/0"')],
    ['StaffList timeStretch="1/0"', XML.replace(/ staves=/, ' timeStretch="1/0" staves=')],
    ["a StaffList len that isn't the edit's range", XML.replace(/ len="[^"]*"/, ' len="9/4"')],
    ["a StaffList on other staves than the edit's", XML.replace(/ staff="0"/, ' staff="1"')],
    ["two StaffLists", XML + '<StaffList staff="0" staves="1"/>'],
    ["a Staff outside the edit's staves", XML.replace('<Staff id="0">', '<Staff id="3">')],
    ["location fractions 1/0", afterStaff("<location><fractions>1/0</fractions></location>" + rest)],
    ["location fractions written with an entity", afterStaff("<location><fractions>1&#47;0</fractions></location>")],
    ["chord duration 1/0", XML.replace("<Chord>", "<Chord><duration>1/0</duration>")],
    ["chord duration 0", XML.replace("<Chord>", "<Chord><duration>0/1</duration>")],
    ["old-style duration n=0", XML.replace("<Chord>", '<Chord><duration z="1" n="0"/>')],
    ["lyrics ticks_f 3/0", XML.replace("<ticks_f>3/8</ticks_f>", "<ticks_f>3/0</ticks_f>")],
    ["tuplet normalNotes 0", afterStaff("<Tuplet><normalNotes>0</normalNotes><actualNotes>3</actualNotes></Tuplet>")],
    ["tuplet actualNotes -2", afterStaff("<Tuplet><normalNotes>2</normalNotes><actualNotes>-2</actualNotes></Tuplet>")],
    ["voiceOffset voice id 99", afterStaff('<voiceOffset><voice id="99">0</voice></voiceOffset>')],
    ["a location leaving the staff", afterStaff("<location><staves>5</staves></location>")],
    ["a location past voice 4", afterStaff("<location><voices>9</voices></location>")],
    ["track out of the staff", XML.replace("<Chord>", "<Chord><track>9999</track>")],
    ["track2 out of the edit's staves", afterStaff('<Spanner type="Slur"><Slur><track2>9999</track2></Slur></Spanner>')],
    ["an item's <voice>99</voice>", XML.replace("<Chord>", "<Chord><voice>99</voice>")],
    ["an item's <voice>4</voice> (the next staff down)", XML.replace("<Chord>", "<Chord><voice>4</voice>")],
    ["a nested location that moved 1.0.10's voice count, not the paste position",
        afterStaff('<Spanner type="Slur"><Slur></Slur><next><location><voices>3</voices></location></next></Spanner><location><voices>-3</voices></location>' + rest)],
    ["a line ending on a staff outside the edit's", afterStaff('<Spanner type="Slur"><Slur></Slur><next><location><staves>2</staves></location></next></Spanner>')],
    ["a staffMove off the top of the score", XML.replace("<Chord>", "<Chord><staffMove>-1</staffMove>")],
    ["a staffMove far down", XML.replace("<Chord>", "<Chord><staffMove>99</staffMove>")],
    ["a DOCTYPE", XML.replace(/^(<\?xml[^>]*\?>)/, '$1<!DOCTYPE StaffList [<!ENTITY e "x">]>')],
    ["CDATA", XML.replace("<pitch>72</pitch>", "<pitch><![CDATA[72]]></pitch>")],
    ["no XML at all", 12345],
    // Second review (2026-11-29)
    ['StaffList len="2160" (plain: 2160 whole notes to the paste code, not ticks)', XML.replace(/ len="[^"]*"/, ' len="2160"')],
    ['StaffList len="1125001/1000000" (rounds to the range, isn\'t it)', XML.replace(/ len="[^"]*"/, ' len="1125001/1000000"')],
    ["a StaffList tick that isn't the edit's start", XML.replace(/ tick="[^"]*"/, ' tick="0/1"')],
    ['StaffList tick="4320" (plain)', XML.replace(/ tick="[^"]*"/, ' tick="4320"')],
    ['StaffList staff=" 0" (a space)', XML.replace(/ staff="0"/, ' staff=" 0"')],
    ['<Staff id="0 "> (the paste code reads "0 " as 0, "1 " too)', XML.replace('<Staff id="0">', '<Staff id="0 ">')],
    ["<voice> 1</voice> with a space", XML.replace("<Chord>", "<Chord><voice> 1</voice>")],
    ["a duplicate attribute", XML.replace(' staff="0"', ' staff="0" staff="1"')],
    ['a quoted ">" hiding len="1/0"', XML.replace(' staves="1"', ' x=">" len="1/0" staves="1"').replace(/ len="9\/8"/, "")],
    ["a voiceOffset far past the edit", XML.replace('<voice id="0">0</voice>', '<voice id="0">999999999</voice>')],
    ["a voiceOffset before the edit", XML.replace('<voice id="0">0</voice>', '<voice id="0">-1</voice>')],
    ["a measure repeat of 3 measures", afterStaff("<MeasureRepeat><subtype>3</subtype><durationType>measure</durationType></MeasureRepeat>")],
    ["denominators whose common denominator overflows", afterStaff("<location><fractions>1/999983</fractions></location><location><fractions>1/999979</fractions></location>")],
    ["an unclosed tag", XML.replace("<pitch>72</pitch>", "<pitch>72</pitch><fractions a=1 ")],
    // Third review: nested tuplets multiply their denominators (the common-denominator check only saw 8191 once)
    ["five nested 1:8191 tuplets", afterStaff("<Tuplet><normalNotes>1</normalNotes><actualNotes>8191</actualNotes><baseNote>eighth</baseNote></Tuplet>".repeat(5) + rest)],
    ["four nested triplets", afterStaff("<Tuplet><normalNotes>2</normalNotes><actualNotes>3</actualNotes><baseNote>eighth</baseNote></Tuplet>".repeat(4) + rest)],
    ["two nested 1:9999 tuplets", afterStaff("<Tuplet><normalNotes>1</normalNotes><actualNotes>9999</actualNotes><baseNote>eighth</baseNote></Tuplet>".repeat(2) + rest)],
]) {
    test(`refused: ${why}`, () => {
        const problem = editProblem(edit(xml, range));
        assert.equal(typeof problem, "string", `expected a refusal for ${why}`);
    });
}

test("a voice offset up to the edit's length and a measure repeat of 1, 2 or 4 pass", () => {
    assert.equal(editProblem(edit(XML.replace('<voice id="0">0</voice>', '<voice id="0">2160</voice>'))), null);
    for (const n of [1, 2, 4]) {
        assert.equal(editProblem(edit(afterStaff(`<MeasureRepeat><subtype>${n}</subtype><durationType>measure</durationType></MeasureRepeat>`))), null);
    }
    // an articulation's subtype is a name, and fine
    assert.equal(editProblem(edit(XML.replace("<Chord>", "<Chord><Articulation><subtype>articStaccatoBelow</subtype></Articulation>"))), null);
});

// Input built to make a backtracking scan slow (it took seconds to over a minute and stalled every room
// on the relay): must stay linear.
for (const [why, xml] of [
    ["a 100 KB attribute name with no value", XML.replace("<Staff id=\"0\">", "<Staff " + "a".repeat(100_000) + "=>")],
    ["'<fractions a=1 ' repeated to 1.8 MB", "<fractions a=1 ".repeat(Math.floor(1_800_000 / 15))],
    ["'<voice ' repeated to 1.8 MB", "<voice ".repeat(Math.floor(1_800_000 / 7))],
    ["one tag with 1.8 MB of quote characters", '<StaffList x="' + "'".repeat(1_800_000)],
]) {
    test(`checked quickly: ${why}`, () => {
        const t0 = performance.now();
        const problem = editProblem(edit(xml));
        const ms = performance.now() - t0;
        console.log(`  ${why}: ${ms.toFixed(1)} ms (${problem})`);
        assert.ok(ms < 50, `${ms} ms`);
    });
}

const tuplet = (n, a) => `<Tuplet><normalNotes>${n}</normalNotes><actualNotes>${a}</actualNotes><baseNote>eighth</baseNote></Tuplet>`;
test("real tuplets pass: 7-, 11-, 13- and 17-tuplets in one edit, triplets three deep, closed ones not counted as nested", () => {
    // one after the other, each with a position inside it
    const mixed = [[4, 7], [8, 11], [8, 13], [16, 17]].map(([n, a]) =>
        `${tuplet(n, a)}${rest}<location><fractions>1/${(a * 8)}</fractions></location>${rest}<endTuplet/>`).join("");
    assert.equal(editProblem(edit(afterStaff(mixed))), null);
    assert.equal(editProblem(edit(afterStaff(tuplet(2, 3).repeat(3) + rest + "<endTuplet/>".repeat(3)))), null);
    assert.equal(editProblem(edit(afterStaff((tuplet(2, 3) + rest + "<endTuplet/>").repeat(10)))), null);
});

test("cross-staff lines and moves inside the edit's staves pass", () => {
    const two = XML.replace(' staves="1"', ' staves="2"');
    const r = { staffTo: 2 };
    assert.equal(editProblem(edit(two.replace("<Chord>", "<Chord><staffMove>1</staffMove>"), r)), null);
    assert.equal(editProblem(edit(two.replace(/(<Staff id="0">)/,
        '$1<Spanner type="Slur"><Slur></Slur><next><location><staves>1</staves><fractions>1/4</fractions></location></next></Spanner>'), r)), null);
});

test("a big edit is checked quickly", () => {
    const body = XML.match(/<Chord>[\s\S]*<\/Staff>/)[0].replace("</Staff>", "");
    const big = XML.replace("</Staff>", body.repeat(Math.floor(1_700_000 / body.length)) + "</Staff>");
    const t0 = performance.now();
    assert.equal(editProblem(edit(big)), null);
    const ms = performance.now() - t0;
    console.log(`  ${(big.length / 1e6).toFixed(1)} MB edit checked in ${ms.toFixed(1)} ms`);
    assert.ok(ms < 200, `${ms} ms`);
});
