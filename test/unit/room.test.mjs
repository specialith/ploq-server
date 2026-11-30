// The Room Durable Object's edit log, snapshots and catch-up, against in-memory stand-ins for
// Durable Object storage, R2 and D1 (cloudflare:workers is swapped for a stub by a loader hook).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
    if (spec === "cloudflare:workers") {
        return { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", shortCircuit: true };
    }
    return next(spec, ctx);
}`));
const { Room } = await import("../../src/room.js");

class Storage {
    constructor() { this.map = new Map(); this.reads = 0; }
    async get(k) { this.reads++; return this.map.get(k); }
    async put(k, v) {
        if (typeof k === "object") {
            for (const [kk, vv] of Object.entries(k)) { this.map.set(kk, structuredClone(vv)); }
        } else {
            this.map.set(k, structuredClone(v));
        }
    }
    async delete(keys) { for (const k of [].concat(keys)) { this.map.delete(k); } }
    async deleteAll() { this.map.clear(); }
    async list({ prefix = "", start, end, limit } = {}) {
        const keys = [...this.map.keys()].filter(k => k.startsWith(prefix) && (!start || k >= start) && (!end || k < end)).sort();
        const out = new Map();
        for (const k of keys.slice(0, limit ?? keys.length)) { this.reads++; out.set(k, this.map.get(k)); }
        return out;
    }
}

class Socket {
    constructor(att) { this.att = att; this.sent = []; }
    send(t) { this.sent.push(JSON.parse(t)); }
    serializeAttachment(a) { this.att = a; }
    deserializeAttachment() { return this.att; }
    close() {}
    of(type) { return this.sent.filter(m => m.type === type); }
}

function makeRoom() {
    const sockets = [];
    const r2 = new Map();
    const ctx = {
        storage: new Storage(),
        blockConcurrencyWhile: async (fn) => fn(),
        getWebSockets: () => sockets,
        acceptWebSocket: (ws) => sockets.push(ws),
        waitUntil: () => {},
    };
    const env = {
        SCORES: {
            gets: 0,
            async put(k, bytes) { r2.set(k, new Uint8Array(bytes)); },
            async get(k) { this.gets++; const b = r2.get(k); return b ? { arrayBuffer: async () => b.buffer } : null; },
        },
        DB: { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) },
    };
    const room = new Room(ctx, env);
    room.meta.projectId = "p_test";
    const join = (id, name) => {
        const ws = new Socket({ id, userId: "u_" + id, name, color: "#000" });
        sockets.push(ws);
        return ws;
    };
    const send = (ws, msg) => room.webSocketMessage(ws, JSON.stringify(msg));
    return { room, ctx, env, join, send, sockets };
}

const zip = (s) => Buffer.from("PK" + s).toString("base64");
const edit = (editId, xml = "<x/>") => ({ type: "edit", editId, tickFrom: 0, tickTo: 1920, staffFrom: 0, staffTo: 1, xml });
const editKeys = (ctx) => [...ctx.storage.map.keys()].filter(k => k.startsWith("edit:")).sort();

test("an edit is stored with the room's counters in one write and reaches the others", async () => {
    const { ctx, join, send } = makeRoom();
    const a = join(1, "Alice");
    const b = join(2, "Bob");
    await send(a, edit(1, "<one/>"));
    assert.equal(b.of("edit")[0].seq, 1);
    assert.equal(b.of("edit")[0].xml, "<one/>");
    assert.deepEqual(a.of("ack")[0], { type: "ack", seq: 1, editId: 1 });
    assert.equal(ctx.storage.map.get("meta").seq, 1);
    assert.ok(ctx.storage.map.get("meta").pendingBytes > 0);
    assert.deepEqual(editKeys(ctx), ["edit:000000000001"]);
});

test("a snapshot deletes exactly the edits it contains and recounts what is left", async () => {
    const { room, ctx, join, send } = makeRoom();
    const a = join(1, "Alice");
    for (let i = 1; i <= 7; i++) {
        await send(a, edit(i, "<e" + i + "/>"));
    }
    const before = ctx.storage.map.get("meta").pendingBytes;
    await send(a, { type: "snapshot-put", baseSeq: 5, title: "T", data: zip("five") });
    assert.equal(a.of("snapshot-saved")[0].baseSeq, 5);
    assert.deepEqual(editKeys(ctx), ["edit:000000000006", "edit:000000000007"]);
    const left = ctx.storage.map.get("edit:000000000006").length + ctx.storage.map.get("edit:000000000007").length;
    assert.equal(room.meta.pendingBytes, left);
    assert.ok(left < before);

    // A second snapshot after more edits: again only its own range goes.
    await send(a, edit(8));
    await send(a, { type: "snapshot-put", baseSeq: 8, title: "T", data: zip("eight") });
    assert.deepEqual(editKeys(ctx), []);
    assert.equal(room.meta.pendingBytes, 0);
    assert.equal(ctx.storage.map.get("meta").pendingBytes, 0);
});

test("a structure change takes the next number, clears the log and everyone else reloads", async () => {
    const { room, ctx, join, send } = makeRoom();
    const a = join(1, "Alice");
    const b = join(2, "Bob");
    await send(a, edit(1));
    await send(b, edit(2));
    await send(a, { type: "structure", editId: 3, title: "T", data: zip("restructured") });
    assert.equal(a.of("ack").at(-1).seq, 3);
    assert.equal(b.of("snapshot").at(-1).reload, true);
    assert.equal(b.of("snapshot").at(-1).baseSeq, 3);
    assert.deepEqual(editKeys(ctx), []);
    assert.equal(room.meta.pendingBytes, 0);
});

test("a late joiner gets the score from memory (no R2 read) and then the newer edits", async () => {
    const { env, join, send } = makeRoom();
    const a = join(1, "Alice");
    await send(a, edit(1));
    await send(a, { type: "snapshot-put", baseSeq: 1, title: "T", data: zip("one") });
    await send(a, edit(2, "<after/>"));
    const c = join(3, "Carol");
    await send(c, { type: "sync", sinceSeq: -1 });
    assert.equal(env.SCORES.gets, 0);
    assert.equal(c.of("snapshot")[0].data, zip("one"));
    assert.deepEqual(c.of("edit").map(m => m.xml), ["<after/>"]);
    assert.equal(c.of("synced")[0].seq, 2);
});

test("after the room slept, the first joiner's score comes from R2, the next one's from memory", async () => {
    const first = makeRoom();
    const a = first.join(1, "Alice");
    await first.send(a, { type: "snapshot-put", baseSeq: 0, title: "T", data: zip("saved") });
    // Same storage and bucket, fresh object (memory gone).
    const again = new Room(first.ctx, first.env);
    await new Promise(r => setTimeout(r, 0)); // constructor's blockConcurrencyWhile
    const c = new Socket({ id: 5, userId: "u_5", name: "Carol", color: "#000" });
    first.sockets.push(c);
    await again.webSocketMessage(c, JSON.stringify({ type: "sync", sinceSeq: -1 }));
    assert.equal(c.of("snapshot")[0].data, zip("saved"));
    assert.equal(first.env.SCORES.gets, 1);
    const d = new Socket({ id: 6, userId: "u_6", name: "Dan", color: "#000" });
    first.sockets.push(d);
    await again.webSocketMessage(d, JSON.stringify({ type: "sync", sinceSeq: -1 }));
    assert.equal(d.of("snapshot")[0].data, zip("saved"));
    assert.equal(first.env.SCORES.gets, 1);
});

test("a full log asks everyone for a snapshot once, not on every refused edit", async () => {
    const { room, join, send } = makeRoom();
    const a = join(1, "Alice");
    const b = join(2, "Bob");
    room.meta.seq = 2000; // as if 2000 edits since the last snapshot
    room.rates.clear();
    await send(a, edit(1));
    await send(a, edit(2));
    await send(a, edit(3));
    assert.equal(a.of("edit-rejected").length, 3);
    assert.equal(b.of("snapshot-request").length, 1);  // the room-wide ask
    assert.equal(a.of("snapshot-request").length, 3);  // the sender is still asked each time
});

test("an uploaded first score (/init) replaces any old edits and is what joiners get", async () => {
    const { room, ctx, join, send } = makeRoom();
    const a = join(1, "Alice");
    await send(a, edit(1));
    await send(a, edit(2));
    const res = await room.fetch(new Request("https://room/init", {
        method: "POST", body: Buffer.from("PKweb"), headers: { "X-Collab-Project-Id": "p_test", "X-Collab-Title": "Web" },
    }));
    assert.equal(await res.text(), "ok");
    assert.deepEqual(editKeys(ctx), []);
    assert.equal(room.meta.baseSeq, 2);
    assert.equal(room.meta.pendingBytes, 0);
    const c = join(3, "Carol");
    await send(c, { type: "sync", sinceSeq: -1 });
    assert.equal(Buffer.from(c.of("snapshot")[0].data, "base64").toString(), "PKweb");
    assert.equal(c.of("edit").length, 0);
});

// --- a removed member's join racing the kick ------------------------------------------
// The Worker checks membership before it forwards a join; a removal landing in between reaches the room as a
// /kick before the socket exists. The room remembers the kick for a while and refuses that user's joins.
test("a join that reaches the room just after a kick of that user is refused (4003); others still join", async () => {
    class ClosingSocket extends Socket {
        close(code, reason) { this.closed = { code, reason }; }
    }
    const RealResponse = globalThis.Response;
    const realPair = globalThis.WebSocketPair;
    globalThis.WebSocketPair = class { constructor() { this[0] = new ClosingSocket(); this[1] = new ClosingSocket(); } };
    // Node's Response refuses status 101; the Workers runtime allows it for WebSocket upgrades.
    globalThis.Response = class extends RealResponse {
        constructor(body, init = {}) { super(body, init.status === 101 ? { ...init, status: 200 } : init); this.webSocket = init.webSocket; }
    };
    try {
        const { room, sockets } = makeRoom();
        const joinReq = (userId) => new Request("https://room/connect", { headers: {
            "X-Collab-User-Id": userId, "X-Collab-User-Name": "N", "X-Collab-Project-Id": "p_test" } });
        await room.fetch(new Request("https://room/kick", { method: "POST", headers: { "X-Collab-User-Id": "u_gone" } }));
        await room.fetch(joinReq("u_gone"));
        const refused = sockets.at(-1);
        assert.deepEqual(refused.closed, { code: 4003, reason: "removed from this score" });
        await room.fetch(joinReq("u_stays"));
        const ok = sockets.at(-1);
        assert.equal(ok.closed, undefined);
        assert.equal(ok.deserializeAttachment().userId, "u_stays");
        // Once the memory has passed, the same user may join again (e.g. invited back).
        room.recentlyKicked.set("u_gone", Date.now() - 31_000);
        await room.fetch(joinReq("u_gone"));
        assert.equal(sockets.at(-1).closed, undefined);
        assert.equal(room.recentlyKicked.has("u_gone"), false);
    } finally {
        globalThis.Response = RealResponse;
        globalThis.WebSocketPair = realPair;
    }
});
