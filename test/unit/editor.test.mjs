import test from "node:test";
import assert from "node:assert/strict";
import { editorResponse, EDITOR_CSP } from "../../src/editor.js";
import { SITE_CSP } from "../../src/site.js";

// A stand-in for an R2 bucket: key -> { body, contentType, contentEncoding }.
const bucket = (objects) => ({
    async get(key) {
        const o = objects[key];
        if (!o) return null;
        return {
            body: o.body,
            httpMetadata: { contentType: o.contentType, contentEncoding: o.contentEncoding },
            httpEtag: `"${key.length}"`,
            async json() { return JSON.parse(o.body); },
        };
    },
});
const env = { EDITOR: bucket({
    "editor/current.json": { body: JSON.stringify({ version: "v42" }), contentType: "application/json" },
    "editor/v42/MuseScoreStudio.wasm": { body: "BR-BYTES", contentType: "application/wasm", contentEncoding: "br" },
    "editor/v42/distr/muapi.js": { body: "BR-JS", contentType: "text/javascript", contentEncoding: "br" },
}) };
const P = `/compose/p_${"a".repeat(24)}`;

test("the editor page loads the current version and only it may compile WebAssembly", async () => {
    const r = await editorResponse(P, env, "GET");
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /src="\/web\/v42\/editor\.js"/);
    assert.match(html, /data-project="p_a{24}"/);
    assert.equal(r.headers.get("content-security-policy"), EDITOR_CSP);
    assert.match(EDITOR_CSP, /script-src 'self' 'wasm-unsafe-eval'/);
    assert.match(EDITOR_CSP, /frame-ancestors 'none'/);
    assert.doesNotMatch(SITE_CSP, /wasm-unsafe-eval/);   // the rest of the site keeps its policy
    assert.equal(r.headers.get("cache-control"), "no-store");
});

test("editor files pass through still compressed, cached for a year", async () => {
    const r = await editorResponse("/web/v42/MuseScoreStudio.wasm", env, "GET");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "application/wasm");
    assert.equal(r.headers.get("content-encoding"), "br");
    assert.equal(r.headers.get("cache-control"), "public, max-age=31536000, immutable");
    const js = await editorResponse("/web/v42/distr/muapi.js", env, "GET");
    assert.equal(js.status, 200);
    assert.equal(js.headers.get("content-type"), "text/javascript");
});

test("unknown files, odd paths and other methods are refused or not the editor's", async () => {
    for (const p of ["/web/v42/nope.js", "/web/v41/MuseScoreStudio.wasm", "/web/v42/../current.json", "/web/v42/a/b/c.js",
        "/web/.hidden/x.js", "/web/v42/.env"]) {
        const r = await editorResponse(p, env, "GET");
        assert.ok(r === null || r.status === 404, p);
    }
    assert.equal(await editorResponse(P, env, "POST"), null);
    assert.equal(await editorResponse("/scores", env, "GET"), null);
    assert.equal(await editorResponse(`/compose/p_${"a".repeat(23)}`, env, "GET"), null);
});

test("a server without an editor bucket, or with nothing uploaded, answers 404", async () => {
    assert.equal((await editorResponse(P, {}, "GET")).status, 404);
    assert.equal((await editorResponse("/web/v42/MuseScoreStudio.wasm", {}, "GET")).status, 404);
    assert.equal((await editorResponse(P, { EDITOR: bucket({}) }, "GET")).status, 404);
});
