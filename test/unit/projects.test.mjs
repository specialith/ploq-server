// Invite links: on the website's address when the website asked (the web editor at ploq.app/compose/<id>
// only accepts a link on the address it was served from), on PUBLIC_ORIGIN for everyone else (the app).
import test from "node:test";
import assert from "node:assert/strict";
import { inviteOrigin } from "../../src/projects.js";

const PUBLIC = "https://collab.ploq.app";
const SITE = "https://ploq.app";

test("a request through the website gets the website's address", () => {
    assert.equal(inviteOrigin(new URL(`${SITE}/api/projects/p_x/invites`), { siteOrigin: SITE }, PUBLIC), SITE);
});

test("the app (on PUBLIC_ORIGIN) keeps PUBLIC_ORIGIN", () => {
    assert.equal(inviteOrigin(new URL(`${PUBLIC}/api/projects/p_x/invites`), { siteOrigin: SITE }, PUBLIC), PUBLIC);
});

test("self-host (no website address) and other hosts get PUBLIC_ORIGIN", () => {
    assert.equal(inviteOrigin(new URL(`${PUBLIC}/api/x`), {}, PUBLIC), PUBLIC);
    assert.equal(inviteOrigin(new URL("https://evil.example/api/x"), { siteOrigin: SITE }, PUBLIC), PUBLIC);
});
