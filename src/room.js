// The Room Durable Object: one per shared score. Orders edits, tracks who is
// connected, and brings late joiners up to date. No measure locks since
// 2026-11-25: the edit order (seq) decides who wins a measure.

import { DurableObject } from "cloudflare:workers";
import { base64ToBytes, bytesToBase64, scoreKey, cleanName } from "./http.js";
import { cleanPresence } from "./presence.js";
import { editProblem } from "./editcheck.js";

const shortId = (id) => String(id || "").replace(/^[up]_/, "").slice(0, 6);

const MAX_SNAPSHOT_B64 = 24 * 1024 * 1024;  // ~18 MB score
const MAX_STORED_EDIT = 1_800_000;          // DO storage values must stay under 2 MB
const COMPACT_AFTER_EDITS = 300;            // then ask for a fresh snapshot
const MAX_PENDING_EDITS = 2000;             // refuse edits until a snapshot arrives
const MAX_PENDING_BYTES = 32 * 1024 * 1024; // ...or once the stored edits add up to this much
// Per-connection limits (the app sends cursors twice a second, edits and selections per keystroke).
// Without them one connection could burn the whole service's daily storage writes.
const RATE_BURST = 120;                     // messages a connection may send at once (a reconnect flushes held edits)...
const RATE_PER_SEC = 20;                    // ...refilled at this rate
const EDIT_BURST = 120;                     // edits (2 storage writes each) at once...
const KICK_MEMORY_MS = 30_000;              // a removed member's joins are refused this long after the kick
const EDIT_PER_SEC = 5;                     // ...and sustained: protects the daily storage-write budget
const RATE_CLOSE_AFTER_DROPS = 500;         // dropped messages before the connection is closed
const MAX_PRESENCE_MSG = 64 * 1024;         // cursor / selection messages (a big select-all fits)
const SNAPSHOT_BURST = 10;                  // accepted snapshots / structure changes a connection may send at once...
const SNAPSHOT_REFILL_MS = 3000;            // ...then one more every 3 s (each writes the whole score to R2)
const SYNC_PAGE = 100;                      // edits read per page when bringing a client up to date
const FULL_LOG_ASK_MS = 10_000;             // a full log asks everyone for a snapshot at most this often

const editKey = (seq) => `edit:${String(seq).padStart(12, "0")}`;

export class Room extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        // Room-wide counters; persisted, reloaded after the object sleeps.
        this.meta = { seq: 0, nextClientId: 1, baseSeq: 0, hasSnapshot: false, title: "", projectId: "", lastCompactAsk: 0,
                      pendingBytes: 0 };
        // Per-connection rate state, in memory only (a sleeping room has no traffic to limit).
        this.rates = new Map();
        // userId -> when they were removed from the score (memory only; the race it closes lasts milliseconds).
        this.recentlyKicked = new Map();
        // The room's saved score as last written, { key, baseSeq, data (base64) }, so a joiner gets it without
        // an R2 read and a re-encode inside the no-interleave block. Memory only: after the room sleeps,
        // the first sync reads R2 once and fills it again.
        this.snapCache = null;
        ctx.blockConcurrencyWhile(async () => {
            const saved = await ctx.storage.get("meta");
            if (saved) {
                this.meta = { ...this.meta, ...saved };
            }
        });
    }

    async saveMeta() {
        await this.ctx.storage.put("meta", this.meta);
    }

    // --- connections (only reached through the Worker's membership check) ---

    async fetch(request) {
        // From the Worker only (Durable Objects aren't reachable directly):
        // a score uploaded on the website becomes this room's first score.
        if (new URL(request.url).pathname === "/init" && request.method === "POST") {
            const projectId = request.headers.get("X-Collab-Project-Id") || "";
            const title = decodeURIComponent(request.headers.get("X-Collab-Title") || "") || "Untitled score";
            const bytes = new Uint8Array(await request.arrayBuffer());
            await this.env.SCORES.put(scoreKey(projectId), bytes, {
                httpMetadata: { contentType: "application/x-musescore" },
                customMetadata: { baseSeq: String(this.meta.seq), title },
            });
            this.snapCache = null; // filled by the first sync
            // Edits the new score replaces (normally none: /init comes before anyone joins). Deleted here so
            // every stored edit is above baseSeq, which putSnapshot's key-range cleanup relies on.
            if (this.meta.seq > this.meta.baseSeq) {
                const old = await this.ctx.storage.list({ prefix: "edit:", end: editKey(this.meta.seq + 1) });
                const keys = [...old.keys()];
                for (let i = 0; i < keys.length; i += 128) {
                    await this.ctx.storage.delete(keys.slice(i, i + 128));
                }
            }
            this.meta.pendingBytes = 0;
            this.meta.projectId = projectId;
            this.meta.hasSnapshot = true;
            this.meta.baseSeq = this.meta.seq;
            this.meta.title = title;
            await this.saveMeta();
            return new Response("ok");
        }

        const path = new URL(request.url).pathname;
        // Owner removed someone: disconnect them now (they can't reconnect -
        // the Worker checks membership on every connection).
        if (path === "/kick" && request.method === "POST") {
            const gone = request.headers.get("X-Collab-User-Id") || "";
            // A join that passed the membership check just before the removal may reach the room just after
            // this kick: remember the removal for a little while and refuse such joins too.
            const now = Date.now();
            for (const [id, at] of this.recentlyKicked) {
                if (now - at >= KICK_MEMORY_MS) {
                    this.recentlyKicked.delete(id);
                }
            }
            this.recentlyKicked.set(gone, now);
            for (const ws of this.sockets()) {
                if (this.info(ws).userId === gone) {
                    try {
                        ws.close(4003, "removed from this score");
                    } catch {
                        // already closed
                    }
                }
            }
            return new Response("ok");
        }
        // Score deleted: disconnect everyone and forget everything.
        if (path === "/purge" && request.method === "POST") {
            for (const ws of this.sockets()) {
                try {
                    ws.close(4004, "this score was deleted");
                } catch {
                    // already closed
                }
            }
            await this.ctx.storage.deleteAll();
            this.snapCache = null;
            this.meta = { seq: 0, nextClientId: 1, baseSeq: 0, hasSnapshot: false, title: "", projectId: "", lastCompactAsk: 0,
                          pendingBytes: 0 };
            return new Response("ok");
        }

        const userId = request.headers.get("X-Collab-User-Id") || "";
        const name = decodeURIComponent(request.headers.get("X-Collab-User-Name") || "") || "Guest";
        const projectId = request.headers.get("X-Collab-Project-Id") || "";
        if (!userId || !projectId) {
            return new Response("forbidden", { status: 403 });
        }
        if (this.meta.projectId !== projectId) {
            this.meta.projectId = projectId;
        }

        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        const kickedAt = this.recentlyKicked.get(userId);
        if (kickedAt !== undefined && Date.now() - kickedAt < KICK_MEMORY_MS) {
            this.ctx.acceptWebSocket(server);
            server.close(4003, "removed from this score");
            return new Response(null, { status: 101, webSocket: client });
        }
        this.recentlyKicked.delete(userId);
        const refused = await this.refusal(projectId);
        if (refused) {
            this.ctx.acceptWebSocket(server);
            server.close(4005, refused);
            return new Response(null, { status: 101, webSocket: client });
        }
        this.ctx.acceptWebSocket(server);
        const id = this.meta.nextClientId++;
        await this.saveMeta();
        server.serializeAttachment({ id, userId, name, color: "#888888" });
        return new Response(null, { status: 101, webSocket: client });
    }

    info(ws) {
        return ws.deserializeAttachment() || { id: 0, userId: "", name: "?", color: "#888888" };
    }

    //! Why a new connection to this score is refused (closed with 4005 and this reason), or null.
    //! A deployment can subclass Room to refuse some scores; here every score is open.
    async refusal(_projectId) {
        return null;
    }

    sockets() {
        return this.ctx.getWebSockets();
    }

    send(ws, msg) {
        try {
            ws.send(JSON.stringify(msg));
        } catch {
            // socket already closing; ignore
        }
    }

    broadcast(msg, except) {
        this.broadcastText(JSON.stringify(msg), except);
    }

    broadcastText(text, except) {
        for (const ws of this.sockets()) {
            if (ws !== except) {
                try {
                    ws.send(text);
                } catch {
                    // ignore
                }
            }
        }
    }

    peersOf(sockets) {
        return sockets.map((ws) => {
            const c = this.info(ws);
            return { id: c.id, name: c.name, color: c.color, accountId: shortId(c.userId) };
        });
    }

    // --- messages ---------------------------------------------------------

    async webSocketMessage(ws, data) {
        if (typeof data !== "string") {
            return;
        }
        let msg;
        try {
            msg = JSON.parse(data);
        } catch {
            return;
        }
        // "null", "42", "[]" parse fine but aren't messages; msg.type on null threw.
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
            return;
        }
        if (!this.allow(ws)) {
            // Never drop an edit silently: the app puts a "slow down" edit back in its outbox and resends it.
            if (msg.type === "edit") {
                this.send(ws, { type: "edit-rejected", editId: msg.editId, reason: "slow down" });
            }
            return;
        }
        const me = this.info(ws);

        switch (msg.type) {
        case "join": {
            // The account name is authoritative; the colour is the app's choice.
            me.color = String(msg.color || me.color).slice(0, 16);
            ws.serializeAttachment(me);
            const peers = this.peersOf(this.sockets());
            this.send(ws, {
                type: "welcome",
                clientId: me.id,
                name: me.name,
                seq: this.meta.seq,
                peers,
                snapshot: { exists: this.meta.hasSnapshot, baseSeq: this.meta.baseSeq, title: this.meta.title },
            });
            this.broadcast({ type: "presence", peers }, ws);
            break;
        }

        case "lock":
            break; // apps from before 2026-11-25 still send their selection as a lock: ignored

        case "edit": {
            if (!this.allowEdit(ws)) {
                this.send(ws, { type: "edit-rejected", editId: msg.editId, reason: "slow down" });
                break;
            }
            // No locks: the order given here (seq) decides who wins a measure.
            // Don't let the edit log grow without bound: a client that never
            // answers snapshot-request gets its edits refused until one arrives.
            if (this.meta.seq - this.meta.baseSeq >= MAX_PENDING_EDITS || (this.meta.pendingBytes || 0) >= MAX_PENDING_BYTES) {
                this.send(ws, { type: "edit-rejected", editId: msg.editId, reason: "too many edits since the last saved score" });
                // Anyone connected can save the score, not only this sender (who may never answer). Not on every
                // refused edit, though: each ask makes every member upload the whole score, one room stall each.
                const now = Date.now();
                if (now - (this.lastFullAsk || 0) >= FULL_LOG_ASK_MS) {
                    this.lastFullAsk = now;
                    this.broadcast({ type: "snapshot-request" });
                } else {
                    this.send(ws, { type: "snapshot-request" });
                }
                break;
            }
            // Every numbered edit must be in the log, or a client catching up later would skip it
            // without knowing. One too big to store is refused before it gets a number; the app
            // sends that change as a whole score (structure) instead.
            const out = { ...msg, seq: this.meta.seq + 1, from: me.id, name: me.name };
            const text = JSON.stringify(out);
            if (text.length > MAX_STORED_EDIT) {
                this.send(ws, { type: "edit-rejected", editId: msg.editId, reason: "too big" });
                break;
            }
            // XML the apps would crash on or that writes outside the edit's own staves is never numbered,
            // stored or replayed (see editcheck.js; after the size check, so it never reads more than that).
            // The app sends the whole score instead, as for "too big".
            const problem = editProblem(msg);
            if (problem) {
                this.send(ws, { type: "edit-rejected", editId: msg.editId, reason: "bad edit", detail: problem });
                break;
            }
            this.meta.seq = out.seq;
            this.meta.pendingBytes = (this.meta.pendingBytes || 0) + text.length;
            // Both writes in one call: one atomic storage batch instead of two awaited round trips. The
            // output gate still holds the broadcast and the ack back until they are stored.
            await this.ctx.storage.put({ [editKey(out.seq)]: text, meta: this.meta });
            this.broadcastText(text, ws);
            this.send(ws, { type: "ack", seq: out.seq, editId: msg.editId });

            const pending = this.meta.seq - this.meta.baseSeq;
            if (pending >= COMPACT_AFTER_EDITS && this.meta.seq - this.meta.lastCompactAsk >= 50) {
                this.meta.lastCompactAsk = this.meta.seq;
                await this.saveMeta();
                this.send(ws, { type: "snapshot-request" });
            }
            break;
        }

        case "snapshot-put":
            if (!this.allowSnapshot(ws)) {
                this.send(ws, { type: "snapshot-refused", reason: "too soon after the last one" });
                break;
            }
            if (await this.atomically(() => this.putSnapshot(ws, msg))) {
                this.markSnapshot(ws);
            }
            break;

        case "structure":
            // Instruments, measures, time/key signatures changed: those can't
            // travel as a measure paste, so the sender's whole score becomes
            // the room's score - as a numbered step in the edit order - and
            // everyone else reloads it.
            if (!this.allowSnapshot(ws)) {
                this.send(ws, { type: "edit-rejected", editId: msg.editId, reason: "too soon after the last structure change" });
                break;
            }
            if (await this.atomically(() => this.putSnapshot(ws, msg, me))) {
                this.markSnapshot(ws);
            }
            break;

        case "sync":
            await this.atomically(() => this.sync(ws, Number.isFinite(msg.sinceSeq) ? msg.sinceSeq : -1));
            break;

        case "cursor":
        case "selection": {
            // The only client messages passed on to others. Anything else a
            // client sends is dropped, so nobody can forge server messages
            // (snapshot, welcome, presence...) to other members. Only the
            // fields the apps use go on, checked (see presence.js).
            if (data.length > MAX_PRESENCE_MSG) {
                break;
            }
            const clean = cleanPresence(msg);
            if (clean) {
                this.broadcast({ ...clean, from: me.id, name: me.name }, ws);
            }
            break;
        }

        default:
            break;
        }
    }

    //! Runs fn with no other message handled in between. Storage calls already hold other messages
    //! back, but R2 calls don't: without this, an edit arriving while a structure change was being
    //! written to R2 could take the same edit number, two snapshots could finish out of order (the
    //! older one winning, and the edits between them deleted), and a client catching up could get a
    //! live edit before the score it applies to.
    //! A failure is logged and answers false: one thrown out of blockConcurrencyWhile resets the whole room.
    atomically(fn) {
        return this.ctx.blockConcurrencyWhile(async () => {
            try {
                return await fn();
            } catch (e) {
                console.error("room:", e && e.stack || e);
                return false;
            }
        });
    }

    //! A client's full score → R2 (scores/<projectId>.mscz); drop the edits it already contains.
    //! With `structureFrom` (a structural change by that client) it also takes the next
    //! edit number and is sent to everyone else to reload.
    async putSnapshot(ws, msg, structureFrom = null) {
        const data = typeof msg.data === "string" ? msg.data : "";
        const baseSeq = structureFrom ? this.meta.seq + 1 : Math.trunc(Number(msg.baseSeq));
        if (structureFrom) {
            msg = { ...msg, baseSeq };
        }
        const maxSeq = structureFrom ? this.meta.seq + 1 : this.meta.seq;
        if (!data || data.length > MAX_SNAPSHOT_B64 || !Number.isFinite(baseSeq) || baseSeq < 0 || baseSeq > maxSeq
            || !this.meta.projectId) {
            this.send(ws, { type: "snapshot-refused" });
            return false;
        }
        if (this.meta.hasSnapshot && baseSeq < this.meta.baseSeq) {
            this.send(ws, { type: "snapshot-refused", reason: "older than the one we have" });
            return false;
        }
        let bytes;
        try {
            bytes = base64ToBytes(data);
        } catch {
            this.send(ws, { type: "snapshot-refused", reason: "not base64" });
            return false;
        }
        // A real .mscz is a zip file ("PK").
        if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
            this.send(ws, { type: "snapshot-refused", reason: "not an .mscz file" });
            return false;
        }
        const title = typeof msg.title === "string" && msg.title ? (cleanName(msg.title, 128) || this.meta.title) : this.meta.title;
        await this.env.SCORES.put(scoreKey(this.meta.projectId), bytes, {
            httpMetadata: { contentType: "application/x-musescore" },
            customMetadata: { baseSeq: String(baseSeq), title },
        });

        // The edits this score already contains are seqs baseSeq_old+1..baseSeq (every stored edit is above the
        // room's baseSeq: /init and earlier snapshots deleted the rest). Delete them by key instead of loading up
        // to MAX_PENDING_BYTES of edit text just to measure it. What's left after baseSeq is a handful of edits at
        // most; their sizes are the new pendingBytes.
        const stale = [];
        for (let s = Math.max(0, this.meta.baseSeq) + 1; s <= baseSeq; s++) {
            stale.push(editKey(s));
        }
        for (let i = 0; i < stale.length; i += 128) {
            await this.ctx.storage.delete(stale.slice(i, i + 128));
        }
        let pendingBytes = 0;
        if (baseSeq < this.meta.seq) {
            const rest = await this.ctx.storage.list({ prefix: "edit:", start: editKey(baseSeq + 1) });
            for (const v of rest.values()) {
                pendingBytes += typeof v === "string" ? v.length : 0;
            }
        }
        this.meta.pendingBytes = pendingBytes;

        this.meta.hasSnapshot = true;
        this.meta.baseSeq = baseSeq;
        this.meta.title = title;
        if (structureFrom) {
            this.meta.seq = baseSeq;
        }
        await this.saveMeta();
        this.snapCache = { key: scoreKey(this.meta.projectId), baseSeq, data };
        // One D1 write per new title or per minute, not per snapshot (D1 writes are a daily budget). Not awaited:
        // it's only the dashboard's title and date, and waiting for it held every other message in the room back.
        const now = Date.now();
        if (title !== this.lastDbTitle || now - (this.lastDbWrite || 0) >= 60_000) {
            this.lastDbTitle = title;
            this.lastDbWrite = now;
            this.ctx.waitUntil(this.env.DB.prepare("UPDATE projects SET title = ?, updated_at = ? WHERE id = ?")
                .bind(title, now, this.meta.projectId).run()
                .catch((e) => console.error("room: title update:", e && e.stack || e)));
        }

        if (structureFrom) {
            this.broadcast({ type: "snapshot", reload: true, baseSeq, title, data, from: structureFrom.id,
                             name: structureFrom.name }, ws);
            this.send(ws, { type: "ack", seq: baseSeq, editId: msg.editId });
        } else {
            this.send(ws, { type: "snapshot-saved", baseSeq });
        }
        return true;
    }

    //! Bring a client up to date: the edits after `sinceSeq`, or — if it has
    //! nothing usable — the whole score first, then the edits after it.
    async sync(ws, sinceSeq) {
        let from = sinceSeq;
        if (sinceSeq < this.meta.baseSeq || sinceSeq > this.meta.seq) {
            const data = await this.snapshotData();
            if (data === null) {
                this.send(ws, { type: "no-snapshot", seq: this.meta.seq });
                return;
            }
            this.send(ws, { type: "snapshot", baseSeq: this.meta.baseSeq, title: this.meta.title, data });
            from = this.meta.baseSeq;
        }
        // In pages: the log can hold up to MAX_PENDING_BYTES, too much to load at once.
        let start = editKey(from + 1);
        for (;;) {
            const page = await this.ctx.storage.list({ prefix: "edit:", start, limit: SYNC_PAGE });
            let last = null;
            for (const [key, text] of page) {
                try {
                    ws.send(text);
                } catch {
                    return;
                }
                last = key;
            }
            if (page.size < SYNC_PAGE || last === null) {
                break;
            }
            start = last + "\u0000"; // the first key after the last one sent
        }
        this.send(ws, { type: "synced", seq: this.meta.seq });
    }

    //! The room's saved score as base64: from memory when that copy is the current one, else from R2 (then kept).
    //! null when the room has none.
    async snapshotData() {
        if (!this.meta.hasSnapshot) {
            return null;
        }
        const key = scoreKey(this.meta.projectId);
        const c = this.snapCache;
        if (c && c.key === key && c.baseSeq === this.meta.baseSeq) {
            return c.data;
        }
        const obj = await this.env.SCORES.get(key);
        if (!obj) {
            return null;
        }
        const data = bytesToBase64(new Uint8Array(await obj.arrayBuffer()));
        this.snapCache = { key, baseSeq: this.meta.baseSeq, data };
        return data;
    }

    //! Token bucket per connection; a connection that keeps flooding is closed.
    allow(ws) {
        const now = Date.now();
        let r = this.rates.get(ws);
        if (!r) {
            r = { tokens: RATE_BURST, at: now, drops: 0, snapTokens: SNAPSHOT_BURST, snapAt: now, editTokens: EDIT_BURST, editAt: now };
            this.rates.set(ws, r);
        }
        r.tokens = Math.min(RATE_BURST, r.tokens + ((now - r.at) / 1000) * RATE_PER_SEC);
        r.at = now;
        if (r.tokens >= 1) {
            r.tokens -= 1;
            return true;
        }
        r.drops += 1;
        if (r.drops >= RATE_CLOSE_AFTER_DROPS) {
            try {
                ws.close(1008, "too many messages");
            } catch {
                // already closed
            }
        }
        return false;
    }

    allowEdit(ws) {
        const r = this.rates.get(ws);
        if (!r) {
            return true;
        }
        const now = Date.now();
        r.editTokens = Math.min(EDIT_BURST, r.editTokens + ((now - r.editAt) / 1000) * EDIT_PER_SEC);
        r.editAt = now;
        if (r.editTokens >= 1) {
            r.editTokens -= 1;
            return true;
        }
        return false;
    }

    //! Snapshots and structure changes write the whole score to R2: a small budget per connection
    //! (SNAPSHOT_BURST, refilled every SNAPSHOT_REFILL_MS). Refused ones (bad data) write nothing and don't count.
    allowSnapshot(ws) {
        const r = this.rates.get(ws);
        if (!r) {
            return true;
        }
        const now = Date.now();
        r.snapTokens = Math.min(SNAPSHOT_BURST, r.snapTokens + (now - r.snapAt) / SNAPSHOT_REFILL_MS);
        r.snapAt = now;
        return r.snapTokens >= 1;
    }

    markSnapshot(ws) {
        const r = this.rates.get(ws);
        if (r) {
            r.snapTokens -= 1;
        }
    }

    async webSocketClose(ws, code, reason) {
        this.rates.delete(ws);
        try {
            ws.close(code, reason);
        } catch {
            // already closed
        }
        // One presence message for everyone left (it was rebuilt, and every attachment read again, per person).
        const others = this.sockets().filter((s) => s !== ws);
        if (others.length) {
            this.broadcastText(JSON.stringify({ type: "presence", peers: this.peersOf(others) }), ws);
        }
    }

    async webSocketError(ws) {
        await this.webSocketClose(ws, 1011, "error");
    }
}
