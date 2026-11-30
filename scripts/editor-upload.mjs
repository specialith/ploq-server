// Upload a build of the web editor (Ploq for WebAssembly) to the EDITOR R2 bucket (src/editor.js).
//
//   node scripts/editor-upload.mjs <dir> <version> [--local] [--persist-to <dir>] [-c <wrangler config>]
//
// <dir> is the app's web build output (MuseScoreStudio.js/.wasm, distr/*.js) plus the page's own
// editor.js / editor.css. Each file is brotli-compressed here and stored as editor/<version>/<file>
// with its Content-Type, Content-Encoding: br and a one-year Cache-Control (version URLs never
// change). Then editor/current.json is pointed at <version>, last, so the page switches only once
// every file is there. --local writes to wrangler's local bucket (npm run dev), else the real one.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : null; };
const local = args.includes("--local") && (args.splice(args.indexOf("--local"), 1), true);
const persistTo = flag("--persist-to");
const config = flag("-c") || "wrangler.jsonc";
const [dir, version] = args;
if (!dir || !version || !/^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$/.test(version)) {
    console.error("usage: node scripts/editor-upload.mjs <dir> <version> [--local] [--persist-to <dir>] [-c <config>]");
    process.exit(2);
}

// The bucket bound as EDITOR in the wrangler config.
const conf = fs.readFileSync(config, "utf8");
const bucket = (conf.match(/"binding":\s*"EDITOR",\s*"bucket_name":\s*"([^"]+)"/) || [])[1];
if (!bucket) {
    console.error(`no EDITOR bucket in ${config}`);
    process.exit(1);
}

const TYPES = { ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".css": "text/css",
    ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
// What the page needs; the rest of the build output (upstream's test page, scripts, scores) stays out.
const WANTED = /^(MuseScoreStudio\.(js|wasm)|editor\.(js|css)|distr\/[0-9A-Za-z_-]+\.js)$/;

const files = [];
const walk = (d, rel = "") => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(d, e.name), r);
        else if (WANTED.test(r)) files.push(r);
    }
};
walk(dir);
if (!files.includes("MuseScoreStudio.wasm") || !files.includes("editor.js")) {
    console.error(`${dir} has no MuseScoreStudio.wasm or editor.js`);
    process.exit(1);
}

const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const where = local ? ["--local", ...(persistTo ? ["--persist-to", persistTo] : [])] : ["--remote"];
const put = (key, file, type, encoding, cache) => {
    const r = spawnSync(process.execPath, [wrangler, "r2", "object", "put", `${bucket}/${key}`, "--file", file,
        "--content-type", type, ...(encoding ? ["--content-encoding", encoding] : []), "--cache-control", cache,
        "-c", config, ...where], { stdio: ["ignore", "ignore", "inherit"] });
    if (r.status !== 0) {
        console.error(`upload failed: ${key}`);
        process.exit(1);
    }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ploq-editor-"));
let raw = 0, sent = 0;
for (const f of files) {
    const data = fs.readFileSync(path.join(dir, f));
    const br = zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length } });
    const out = path.join(tmp, "f.br");
    fs.writeFileSync(out, br);
    put(`editor/${version}/${f}`, out, TYPES[path.extname(f)] || "application/octet-stream", "br",
        "public, max-age=31536000, immutable");
    raw += data.length; sent += br.length;
    console.log(`${(br.length / 1e6).toFixed(2).padStart(7)} MB  ${f}`);
}
const cur = path.join(tmp, "current.json");
fs.writeFileSync(cur, JSON.stringify({ version }));
put("editor/current.json", cur, "application/json", null, "no-store");
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`editor ${version}: ${files.length} files, ${(raw / 1e6).toFixed(1)} MB -> ${(sent / 1e6).toFixed(1)} MB brotli, in ${bucket}${local ? " (local)" : ""}`);
