// Small HTTP and encoding helpers shared by the Worker modules.

// Security headers on every response (HSTS: browsers only ever use https here).
export const SECURITY_HEADERS = {
    "x-content-type-options": "nosniff",
    "strict-transport-security": "max-age=31536000",
};

export function json(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", "cache-control": "no-store", ...SECURITY_HEADERS },
    });
}

export const fail = (status, error) => json({ error }, status);

//! Where a score's saved .mscz lives in R2.
export const scoreKey = (projectId) => `scores/${projectId}.mscz`;

export function randomHex(bytes) {
    const b = crypto.getRandomValues(new Uint8Array(bytes));
    return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function randomToken() {
    const b = crypto.getRandomValues(new Uint8Array(32));
    return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(text) {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function sha256Base64url(text) {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Native where the runtime has it (Workers' V8 does): a score is up to 24 MB of base64, and the
// per-character loops below take tens of milliseconds a time inside the room's no-interleave block.
const nativeFromBase64 = typeof Uint8Array.fromBase64 === "function";
const nativeToBase64 = typeof Uint8Array.prototype.toBase64 === "function";

export function base64ToBytes(b64) {
    if (nativeFromBase64) {
        return Uint8Array.fromBase64(b64); // throws on bad input, like atob
    }
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
    }
    return out;
}

export function bytesToBase64(bytes) {
    if (nativeToBase64) {
        return bytes.toBase64();
    }
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
}

// Names and titles: no control characters, no line/paragraph separators (U+2028/2029 break lines in
// confirmation prompts), and no invisible direction / zero-width characters that could make one name look like another.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠-⁩﻿\u2028\u2029]/g;
// Half of a surrogate pair with no other half: not a character, and encodeURIComponent throws on it.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
//! Cut by code point (max characters, not UTF-16 units), so an emoji is never split in two.
export const cleanName = (v, max) => Array.from(String(v ?? "").replace(INVISIBLE, "").replace(LONE_SURROGATE, "").trim())
    .slice(0, max).join("").trimEnd();

export async function readJson(request) {
    try {
        return await request.json();
    } catch {
        return {};
    }
}

//! Rate limit; a missing binding (e.g. an older local setup) means "allow".
export async function allowed(limiter, key) {
    if (!limiter) {
        return true;
    }
    const { success } = await limiter.limit({ key });
    return success;
}

//! The caller's address, for rate limits and email caps. An IPv6 address counts by its /64: one home, phone or
//! server gets a whole /64, so keying on the full address would let one machine pick a fresh one per request.
export const clientIp = (request) => {
    const ip = request.headers.get("CF-Connecting-IP") || "local";
    return ip.includes(":") ? ipv6Prefix64(ip) : ip;
};

//! "2001:db8:1:2:3:4:5:6" -> "2001:db8:1:2::/64"; an IPv4-mapped address (::ffff:1.2.3.4 or ::ffff:102:304) ->
//! the IPv4 address; anything that doesn't parse comes back unchanged.
export function ipv6Prefix64(ip) {
    let addr = String(ip).split("%")[0].toLowerCase();
    // A dotted IPv4 tail (::ffff:1.2.3.4, 64:ff9b::1.2.3.4) becomes its two hex groups.
    const dotted = addr.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (dotted) {
        const b = dotted.slice(2).map(Number);
        if (b.some((n) => n > 255)) {
            return ip;
        }
        addr = `${dotted[1]}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
    }
    const halves = addr.split("::");
    if (halves.length > 2) {
        return ip;
    }
    const part = (s) => (s ? s.split(":") : []);
    const head = part(halves[0]);
    const tail = halves.length === 2 ? part(halves[1]) : [];
    const missing = 8 - head.length - tail.length;
    if ((halves.length === 2 ? missing < 1 : missing !== 0)) {
        return ip;
    }
    const groups = [...head, ...Array(missing).fill("0"), ...tail];
    if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
        return ip;
    }
    const n = groups.map((g) => parseInt(g, 16));
    if (n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) {
        return `${n[6] >> 8}.${n[6] & 255}.${n[7] >> 8}.${n[7] & 255}`;
    }
    return `${n.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

export function bearer(request) {
    const m = (request.headers.get("Authorization") || "").match(/^Bearer\s+(\S+)$/);
    return m ? m[1] : null;
}

//! A path to send the browser back to after sign-in. Only site paths pass;
//! anything that could leave the site (other hosts, "//host", "/\host",
//! schemes, control characters that browsers strip) becomes "/".
export function safeReturnPath(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > 512) {
        return "/scores";
    }
    if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) {
        return "/scores";
    }
    if (/[\u0000-\u001f\u007f]/.test(value)) {
        return "/scores";
    }
    return value;
}

//! One cookie's value from the request, or null.
export function cookieValue(request, name) {
    for (const part of (request.headers.get("Cookie") || "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0 && part.slice(0, i).trim() === name) {
            return part.slice(i + 1).trim() || null;
        }
    }
    return null;
}
