// The Worker's HTTP side (core.js) against an in-memory SQLite with the core schema, counting trips
// to the database: opening a score's room and the score routes look up the sign-in, the score and the
// user's role in one trip (a batch), and answer as before for members, non-members and missing scores.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "../../src/core.js";
import { sha256Hex } from "../../src/http.js";

const SCHEMA = readFileSync(new URL("../../migrations/0001_init.sql", import.meta.url), "utf8");

function newEnv() {
    const sql = new DatabaseSync(":memory:");
    sql.exec(SCHEMA);
    const trips = { n: 0 };
    const exec = (q, b) => {
        const p = sql.prepare(q);
        if (p.columns().length) {
            const results = p.all(...b);
            return { results, meta: { changes: /^\s*select/i.test(q) ? 0 : results.length } };
        }
        return { results: [], meta: { changes: Number(p.run(...b).changes) } };
    };
    const stmt = (q, b = []) => ({
        bind: (...more) => stmt(q, more),
        run: async () => { trips.n++; return exec(q, b); },
        first: async () => { trips.n++; return exec(q, b).results[0] || null; },
        all: async () => { trips.n++; return exec(q, b); },
        _q: q,
        _b: b,
    });
    const roomCalls = [];
    const r2 = new Set();
    const env = {
        DB: {
            prepare: (q) => stmt(q),
            batch: async (list) => {
                trips.n++;
                sql.exec("BEGIN");
                try {
                    const out = list.map((s) => exec(s._q, s._b));
                    sql.exec("COMMIT");
                    return out;
                } catch (e) {
                    sql.exec("ROLLBACK");
                    throw e;
                }
            },
        },
        ROOMS: {
            idFromName: (name) => name,
            get: (room) => ({
                fetch: async (req, init) => {
                    const r = req instanceof Request ? req : new Request(req, init);
                    roomCalls.push({ room, path: new URL(r.url).pathname, headers: r.headers });
                    return new Response("ok");
                },
            }),
        },
        SCORES: { delete: async (k) => { r2.delete(k); } },
        PUBLIC_ORIGIN: "http://127.0.0.1:8799",
    };
    return { env, sql, trips, roomCalls, r2 };
}

const app = createApp();
const ctx = { waitUntil: () => {} };
const ORIGIN = "http://127.0.0.1:8799";

async function seed(sql) {
    const now = Date.now();
    const add = (q, ...b) => sql.prepare(q).run(...b);
    add("INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)", "u_" + "a".repeat(24), "Alice", now);
    add("INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)", "u_" + "b".repeat(24), "Bob", now + 1);
    add("INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)", "u_" + "c".repeat(24), "Carol", now + 2);
    const tok = {};
    for (const [who, created] of [["alice", now], ["bob", now], ["carol", now], ["stale", now - 181 * 86400_000]]) {
        tok[who] = `${who}-token`;
        const uid = { alice: "a", bob: "b", carol: "c", stale: "b" }[who];
        add("INSERT INTO tokens (token_hash, user_id, created_at, kind) VALUES (?, ?, ?, 'app')",
            await sha256Hex(tok[who]), "u_" + uid.repeat(24), created);
    }
    add("INSERT INTO projects (id, owner_id, title, room, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        "p_" + "1".repeat(24), "u_" + "a".repeat(24), "Sonata", "f".repeat(32), now, now);
    add("INSERT INTO members (project_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)", "p_" + "1".repeat(24), "u_" + "a".repeat(24), now);
    add("INSERT INTO members (project_id, user_id, role, joined_at) VALUES (?, ?, 'editor', ?)", "p_" + "1".repeat(24), "u_" + "b".repeat(24), now);
    add("INSERT INTO invites (code, project_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        "e".repeat(24), "p_" + "1".repeat(24), "u_" + "a".repeat(24), now, now + 86400_000);
    return tok;
}

const PID = "p_" + "1".repeat(24);
const ROOM = "f".repeat(32);
const BOB = "u_" + "b".repeat(24);

function call(env, path, { token, method = "GET", ws = false } = {}) {
    const headers = {};
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    if (ws) {
        headers.Upgrade = "websocket";
    }
    return app.fetch(new Request(ORIGIN + path, { method, headers }), env, ctx);
}

test("a member opens a score's room with one trip to the database", async () => {
    const { env, sql, trips, roomCalls } = newEnv();
    const tok = await seed(sql);
    trips.n = 0;
    const r = await call(env, `/room/${ROOM}`, { token: tok.bob, ws: true });
    assert.equal(r.status, 200); // the room stub's answer (a real room answers 101)
    assert.equal(trips.n, 1);
    assert.equal(roomCalls.length, 1);
    assert.equal(roomCalls[0].room, ROOM);
    assert.equal(roomCalls[0].headers.get("X-Collab-User-Id"), BOB);
    assert.equal(roomCalls[0].headers.get("X-Collab-User-Name"), "Bob");
    assert.equal(roomCalls[0].headers.get("X-Collab-Project-Id"), PID);
});

test("a room refuses non-members, unknown rooms, old sign-ins and plain requests", async () => {
    const { env, sql, trips, roomCalls } = newEnv();
    const tok = await seed(sql);
    trips.n = 0;
    assert.equal((await call(env, `/room/${ROOM}`, { token: tok.carol, ws: true })).status, 403);
    assert.equal(trips.n, 1);
    assert.equal((await call(env, `/room/${"0".repeat(32)}`, { token: tok.bob, ws: true })).status, 404);
    assert.equal((await call(env, `/room/${ROOM}`, { token: tok.stale, ws: true })).status, 401);
    assert.equal((await call(env, `/room/${ROOM}`, { ws: true })).status, 401);
    assert.equal((await call(env, `/room/${ROOM}`, { token: tok.bob })).status, 426);
    assert.equal(roomCalls.length, 0);
});

test("a score's details take one trip, and say the same as before", async () => {
    const { env, sql, trips } = newEnv();
    const tok = await seed(sql);
    trips.n = 0;
    const r = await call(env, `/api/projects/${PID}`, { token: tok.bob });
    assert.equal(r.status, 200);
    assert.equal(trips.n, 1);
    const body = await r.json();
    assert.equal(body.projectId, PID);
    assert.equal(body.title, "Sonata");
    assert.equal(body.role, "editor");
    assert.equal(body.ownerName, "Alice");
    assert.equal(typeof body.updatedAt, "number");
    assert.equal((await call(env, `/api/projects/${PID}`, { token: tok.carol })).status, 403);
    assert.equal((await call(env, `/api/projects/p_${"9".repeat(24)}`, { token: tok.bob })).status, 403);
    assert.equal((await call(env, `/api/projects/${PID}`, { token: tok.stale })).status, 401);
});

test("members list and 'Open in Ploq' use the score looked up with the sign-in", async () => {
    const { env, sql, trips } = newEnv();
    const tok = await seed(sql);
    trips.n = 0;
    const m = await call(env, `/api/projects/${PID}/members`, { token: tok.bob });
    assert.equal(m.status, 200);
    assert.equal(trips.n, 2); // sign-in + score, then the members
    assert.deepEqual((await m.json()).members.map((x) => x.name), ["Alice", "Bob"]);
    trips.n = 0;
    const o = await call(env, `/api/projects/${PID}/open`, { token: tok.bob, method: "POST" });
    assert.equal(o.status, 200);
    assert.equal(trips.n, 2); // sign-in + score, then the login code
    assert.match((await o.json()).url, /^ploq:\/\/open\/p_1{24}\?code=[0-9a-f]{32}$/);
});

test("removing a member drops them and the invite links together, and kicks them from the room", async () => {
    const { env, sql, roomCalls } = newEnv();
    const tok = await seed(sql);
    assert.equal((await call(env, `/api/projects/${PID}/members/${BOB}`, { token: tok.bob, method: "DELETE" })).status, 403);
    const r = await call(env, `/api/projects/${PID}/members/${BOB}`, { token: tok.alice, method: "DELETE" });
    assert.equal(r.status, 200);
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM members WHERE user_id = ?").get(BOB).n, 0);
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM invites").get().n, 0);
    assert.deepEqual(roomCalls.map((c) => [c.room, c.path, c.headers.get("X-Collab-User-Id")]), [[ROOM, "/kick", BOB]]);
});

test("deleting a score removes its rows, its file and the live room's data", async () => {
    const { env, sql, roomCalls, r2 } = newEnv();
    const tok = await seed(sql);
    r2.add(`scores/${PID}.mscz`);
    assert.equal((await call(env, `/api/projects/${PID}`, { token: tok.bob, method: "DELETE" })).status, 403);
    const r = await call(env, `/api/projects/${PID}`, { token: tok.alice, method: "DELETE" });
    assert.equal(r.status, 200);
    for (const t of ["projects", "members", "invites"]) {
        assert.equal(sql.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, t);
    }
    assert.equal(r2.size, 0);
    assert.deepEqual(roomCalls.map((c) => [c.room, c.path]), [[ROOM, "/purge"]]);
});

test("other signed-in routes still look up the sign-in alone", async () => {
    const { env, sql, trips } = newEnv();
    const tok = await seed(sql);
    trips.n = 0;
    const r = await call(env, "/api/me", { token: tok.alice });
    assert.equal(r.status, 200);
    assert.equal(trips.n, 1);
    assert.equal((await r.json()).name, "Alice");
});
