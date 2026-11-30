// The web editor: Ploq in the browser (the app built for WebAssembly).
//
//   GET /compose/p_<24hex>      the editor page for one score (a small shell; the app signs in with
//                              the site's cookie, joins the room and loads the score itself)
//   GET /web/<version>/<file>  the editor's files, from the EDITOR R2 bucket
//
// The files live in R2, not in the Worker's static assets: those are capped at 25 MiB per file
// and the app's .wasm is ~80 MB. They are uploaded already brotli-compressed by
// scripts/editor-upload.mjs under editor/<version>/<file> (Content-Type and Content-Encoding stored
// with each object), and passed through as they are (encodeBody "manual": no second compression).
// editor/current.json ({ "version": "..." }) says which version the page loads, so a new editor is
// an upload, not a deploy. Version URLs never change, so they are cached for a year.
//
// Without an EDITOR bucket (a server that doesn't offer the editor) both routes answer 404.

import { SECURITY_HEADERS } from "./http.js";

// Only the editor page may compile WebAssembly ('wasm-unsafe-eval'); the rest of the site keeps
// SITE_CSP. Qt adds <style> elements to its canvas container, hence style-src 'unsafe-inline'.
// connect-src 'self' covers the room's WebSocket on this same host.
export const EDITOR_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; "
    + "style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; "
    + "form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

const PAGE_RE = /^\/compose\/(p_[0-9a-f]{24})$/;
const FILE_RE = /^\/web\/([0-9A-Za-z][0-9A-Za-z._-]{0,39})\/((?:[0-9A-Za-z_-]+\/)?[0-9A-Za-z_][0-9A-Za-z._-]{0,79})$/;
const YEAR = "public, max-age=31536000, immutable";

const notFound = () => new Response("not found\n", { status: 404, headers: { "content-type": "text/plain", ...SECURITY_HEADERS } });

async function currentVersion(env) {
    const obj = await env.EDITOR.get("editor/current.json");
    if (!obj) {
        return null;
    }
    try {
        const v = String((await obj.json()).version || "");
        return /^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$/.test(v) ? v : null;
    } catch {
        return null;
    }
}

const page = (version, projectId) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, interactive-widget=resizes-content">
<meta name="theme-color" content="#f5f5f5">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Ploq">
<title>Ploq</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/web/${version}/editor.css">
<script type="module" src="/web/${version}/editor.js"></script>
</head>
<body data-project="${projectId}" data-version="${version}">
<div id="status" class="status" role="status"><div class="mark"></div><div class="what">Opening your score</div><div class="bar"></div><div class="detail">Downloading Ploq…</div></div>
<div id="screen"></div>
<noscript>Ploq needs JavaScript.</noscript>
</body>
</html>
`;

//! Whether this server has a web editor to open (an EDITOR bucket with an uploaded version).
export async function editorAvailable(env) {
    return Boolean(env.EDITOR && await currentVersion(env));
}

//! The editor's page or one of its files, or null if the path is neither.
export async function editorResponse(path, env, method) {
    if (method !== "GET" && method !== "HEAD") {
        return null;
    }
    let m = path.match(PAGE_RE);
    if (m) {
        const version = env.EDITOR ? await currentVersion(env) : null;
        if (!version) {
            return notFound();
        }
        return new Response(method === "HEAD" ? null : page(version, m[1]), {
            headers: {
                "content-type": "text/html; charset=utf-8",
                "cache-control": "no-store",
                "x-frame-options": "DENY",
                "referrer-policy": "no-referrer",
                "content-security-policy": EDITOR_CSP,
                ...SECURITY_HEADERS,
            },
        });
    }
    m = path.match(FILE_RE);
    if (m) {
        if (!env.EDITOR || m[2].includes("..")) {
            return notFound();
        }
        const obj = await env.EDITOR.get(`editor/${m[1]}/${m[2]}`);
        if (!obj) {
            return notFound();
        }
        const meta = obj.httpMetadata || {};
        const headers = {
            "content-type": meta.contentType || "application/octet-stream",
            "cache-control": YEAR,
            etag: obj.httpEtag,
            ...SECURITY_HEADERS,
        };
        if (meta.contentEncoding) {
            headers["content-encoding"] = meta.contentEncoding;
        }
        return new Response(method === "HEAD" ? null : obj.body, { headers, encodeBody: "manual" });
    }
    return null;
}
