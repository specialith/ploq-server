// The website: one HTML shell for every page. public/app.js (an ES module; the pages are in
// public/js/) reads location.pathname and builds the page; public/app.css styles it. Styles,
// scripts, fonts and images are static assets (wrangler.jsonc "assets"), so the policy allows
// only this site's own files.
//
// A deployment can add pages and change which page scripts are preloaded:
//   siteResponse(path, { pages: [/^\/more$/], scripts: ["core", "signin", ...] })
//
// It can also name the styles and scripts by a hash of what they hold (site.assets, from
// versionAssets()), so browsers may keep them for good: /app.css?v=<hash>, and an import map
// sends app.js's imports (./js/core.js, ...) to /js/core.js?v=<hash> too. Without site.assets
// the shell names the plain paths, as before.

import { SECURITY_HEADERS } from "./http.js";

export const SITE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; "
    + "connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

// Page paths the shell answers (app.js has the matching routes).
const PAGES = [
    /^\/$/,                       // your scores
    /^\/scores$/,                 // your scores
    /^\/signin$/,
    /^\/app-signin$/,             // signing the desktop app in through the browser
    /^\/j\/[0-9a-f]{24}$/,        // an invite link
    /^\/open\/p_[0-9a-f]{24}$/,   // "Open in Ploq"
    /^\/device\/[0-9a-f]{32}$/,   // "Sign in on another computer"
];
const SCRIPTS = ["core", "signin", "list", "join"];

export const isSitePage = (path, extraPages = []) => [...PAGES, ...extraPages].some((re) => re.test(path));

//! The import map that sends each page script to its versioned URL. The shell inlines it, and
//! the policy allows exactly this text, by its hash.
const importMap = (scripts, v) => JSON.stringify({ imports: Object.fromEntries(scripts.map((s) => [`/js/${s}.js`, `/js/${s}.js?v=${v}`])) });

const shell = (scripts, assets) => {
    const q = assets ? `?v=${assets.version}` : "";
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#000000">
<title>Ploq</title>
${assets ? `<script type="importmap">${assets.importMap}</script>\n` : ""}<link rel="preload" href="/fonts/Inter-Light.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/fonts/Inter-Regular.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/app.css${q}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<script type="module" src="/app.js${q}"></script>
${scripts.map((s) => `<link rel="modulepreload" href="/js/${s}.js${q}">`).join("\n")}
</head>
<body>
<div class="shell">
<header class="wrap top">
<a class="brand" href="/" aria-label="Ploq home"><img src="/brand/ploq-mark-white.svg" alt="" width="35" height="30"><span>Ploq</span></a>
<nav class="nav" id="nav" aria-label="Account"></nav>
</header>
<main class="wrap page" id="main">
<noscript><h1 class="page-title">Turn on JavaScript</h1><p class="copy">This site needs JavaScript to sign you in and show your scores.</p></noscript>
</main>
</div>
</body>
</html>
`;
};

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const base64 = (bytes) => btoa(String.fromCharCode(...bytes));
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

//! What siteResponse needs as site.assets: {version, importMap, scriptHash}, the version being
//! a hash of the shell's styles and scripts (/app.css, /app.js, /js/<script>.js), each read
//! with read(path) -> Response (e.g. path => env.ASSETS.fetch(new URL(path, origin))). Throws
//! if one can't be read: then serve the shell without site.assets (the plain paths).
export async function versionAssets(read, scripts = SCRIPTS) {
    const files = ["/app.css", "/app.js", ...scripts.map((s) => `/js/${s}.js`)];
    const parts = await Promise.all(files.map(async (file) => {
        const r = await read(file);
        if (!r.ok) {
            throw new Error(`${file}: ${r.status}`);
        }
        return new Uint8Array(await r.arrayBuffer());
    }));
    const enc = new TextEncoder();
    const chunks = files.flatMap((file, i) => [enc.encode(`${file}\n${parts[i].length}\n`), parts[i]]);
    const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    chunks.reduce((at, c) => (all.set(c, at), at + c.length), 0);
    const version = hex((await sha256(all)).slice(0, 6));
    const map = importMap(scripts, version);
    return { version, importMap: map, scriptHash: base64(await sha256(enc.encode(map))) };
}

//! The shell for a page path (`route` is the URL path), or null if it isn't a page.
export function siteResponse(route, site = {}) {
    if (!isSitePage(route, site.pages || [])) {
        return null;
    }
    const assets = site.assets || null;
    // The shell is the same for everyone (who you are comes from /api/me), so the browser may
    // keep it (back/forward), but asks again before reusing it: it names the current versions.
    return new Response(shell(site.scripts || SCRIPTS, assets), {
        headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-cache",
            "x-frame-options": "DENY",
            "referrer-policy": "no-referrer",
            "content-security-policy": assets
                ? SITE_CSP.replace("script-src 'self'", `script-src 'self' 'sha256-${assets.scriptHash}'`)
                : SITE_CSP,
            ...SECURITY_HEADERS,
        },
    });
}
