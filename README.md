# ploq-server

The sync server behind **[Ploq](https://ploq.app)**, real-time collaboration for MuseScore.
Everyone in a score sees each other's edits, cursors and selections live.

This repository is public so you can see how that works: how edits from several people are put in
one order, how someone who joins late catches up, how a score is stored, and how pointers travel
between screens. It's the core of the server that runs ploq.app. The hosted service adds accounts
with email and Google sign-in, plans and its own website on top; those parts aren't here.

It isn't packaged or supported as something to run for others. There is no setup guide or update
path, and things can change between versions. You can run it on your own computer to watch it
work (see [Run it locally](#run-it-locally)).

## How it works

It runs on Cloudflare: a Worker in front, one **Durable Object** per shared score (the "room"), D1
(SQLite) for accounts, scores and invites, and R2 for the score files.

**One room per score.** Everyone editing a score is connected to the same room over one WebSocket
each. Because a Durable Object handles one message at a time, the room is the single place that
decides the order of everything that happens in that score.

**Edits are measures, numbered by the room.** When you change something, the app sends the measures
you touched (whole measures, the staves involved, in MuseScore's own clipboard XML) as an `edit`.
The room checks it (`src/editcheck.js`), gives it the next sequence number, stores it and passes it
on to everyone else, who swap those measures in. There are no locks: if two people change the same
measure at the same moment, the one the room numbered last is what everyone ends up with. Changes
that can't travel as measures (instruments, adding or removing measures, time and key signatures)
send the sender's whole score instead (`structure`): it becomes the room's score as a numbered step,
and everyone else reloads it.

**Catching up.** The room keeps the last saved score in R2 plus every numbered edit since. Someone
joining (or coming back after a dropped connection) says which number they have, and gets the score
and/or the edits after it, in order, with nothing interleaved. An app that ever sees a number
skipped knows it missed something and downloads the score again. Every 300 edits the room asks a
connected app for a fresh copy of the score, so the log stays short.

**Pointers and selections** are relayed between people but never stored. The apps send them in
batches about twice a second (each message costs money on Cloudflare), and the room passes on only
the fields the apps use (`src/presence.js`). Each spot is tied to the music (a beat, a staff and an
offset) as well as to a page position, so it lands on the same note for people looking at the score
in different view modes.

**Limits** protect the room: per-connection message and edit rates, a size cap on edits and scores,
and a cap on how many edits it holds before it needs a fresh score.

The message protocol is described in full in the app repository,
[ploq-app](https://github.com/specialith/ploq-app) (`docs/collab/PROTOCOL.md`); the app's side is in
`src/collab/` there.

The web editor (`/compose/<id>`) is the Ploq app built for WebAssembly. It runs in the browser and
joins rooms exactly like the desktop app. This server serves its page and files from an R2 bucket;
the build itself comes from ploq-app (`tools/collab/web/README.md`).

## What's in here

| Path | What it is |
|---|---|
| `src/index.js`, `core.js` | The Worker: HTTP API and routing |
| `src/room.js` | The `Room` Durable Object (one per score: orders edits, tracks who is connected, catches late joiners up) |
| `src/editcheck.js` | Checks an edit's measures before the room numbers it |
| `src/presence.js` | What a cursor or selection message may carry on to the others |
| `src/projects.js` | Scores: create, upload, list, invites, members, delete, Open in Ploq |
| `src/auth.js`, `session.js` | Name sign-in, sessions, device links |
| `src/editor.js`, `scripts/editor-upload.mjs` | The web editor's page (`/compose/<id>`) and files (`/web/<version>/...`, from the `EDITOR` R2 bucket) |
| `src/site.js`, `public/` | The website: one page shell for every page path, plus `app.js` and `js/*.js`, `app.css`, fonts and images, served as static assets |
| `migrations/` | D1 schema (accounts, sessions, scores, members, invites, sign-in codes) |
| `relay/server.mjs` | A tiny local relay for app development without Cloudflare (no accounts) |
| `test/` | `unit/` (node:test), `selfhost.test.mjs` (HTTP API), `protocol.test.mjs` (rooms and sync) |

## API

JSON over HTTPS. `*` means signed in: the app sends `Authorization: Bearer <token>`, the website
uses a session cookie.

```
  POST   /api/signup                {name, invite?, setupCode?} -> {userId, name, token}  (sets cookie)
  POST   /api/signout                    *        -> {} (this token stops working)
  POST   /api/device-link                 *        -> {url}  (one-time, 15 min)
  GET    /api/device/<code>                        -> {name, accountId}  (preview, no side effects)
  POST   /api/device/<code>                        -> {name}  (sets cookie; single use)
  GET    /api/me                          *        -> {userId, name, mode, authMethods}
                                                    (signed out: 401 {error, mode, authMethods}, for the sign-in page)
  POST   /api/app-signin                  * {state, challenge} -> {url: ploq://signin?...}  (website -> app sign-in)
  GET    /health                                   -> text (liveness)
  GET    /api/invites/<code>                       -> {title, inviter, inviterId}
  POST   /api/invites/<code>/accept       *        -> {projectId, room, title}
  GET    /api/login/<code>                         -> {name, accountId, title}  (preview, no side effects)
  POST   /api/login/<code>                         -> {token, userId, name, project}  (single use)
  GET    /api/projects                    *        -> {projects}
  POST   /api/projects                    * {title} -> {projectId, room, title}
  POST   /api/projects/upload?title=      * .mscz  -> {projectId, room, title}
  POST   /api/projects/<id>/open          *        -> {url: ploq://open/...}
  POST   /api/projects/<id>/invites       * owner  -> {code, url}
  DELETE /api/projects/<id>/invites       * owner  -> {} (all invite links stop working)
  GET    /api/projects/<id>/members       *        -> {members}
  DELETE /api/projects/<id>/members/<uid> * owner  -> {}
  DELETE /api/projects/<id>               * owner  -> {} (deletes the score for everyone)
  GET    /api/projects/<id>               *        -> {projectId, title, role, ownerName, updatedAt}
  GET    /room/<room>                     * WebSocket (members only)
```

The `/api/dev/*` routes exist only when `DEV_TOOLS=1` and the origin is localhost; never set that
in production.

## Run it locally

Nothing leaves your computer: wrangler runs the Worker, the database and the storage locally.

```sh
npm install
npm run migrate:local   # local D1 under .wrangler/local
npm run dev             # http://127.0.0.1:8799
```

Open http://127.0.0.1:8799 and sign in with a name; the first account is asked for the setup code
(`SETUP_CODE`, 8 characters or more: start the server with
`npm run dev -- --var SETUP_CODE:any-code-here`). To watch the sync with two apps, start the
Ploq app twice with `COLLAB_SERVER=http://127.0.0.1:8799` set, share a score from one and open the
invite link in the other. Without Cloudflare tooling, `relay/server.mjs` is a tiny Node relay with
the same room protocol (no accounts or storage).

Settings (`--var NAME:value` locally, `vars` in `wrangler.jsonc`):

| Setting | Values | What it does |
|---|---|---|
| `PUBLIC_ORIGIN` | `http://127.0.0.1:8799` | The server's address, used in invite and sign-in links. Default: the address the request came in on |
| `SCORE_LIMIT`, `SERVER_SCORE_LIMIT` | a number or `unlimited` | Scores each invited account may own (20), and on the whole server (500) |
| `DEV_TOOLS` | `1` | Test-only routes; honored only on localhost / 127.0.0.1 |

## Tests

```sh
npm run test:unit       # node:test, no server needed
npm run test:server     # HTTP API: fresh database, starts its own server on :8799
npm run test:worker     # rooms and sync against the Worker: fresh database, its own server on :8799
npm test                # rooms and sync against the local relay (relay/), which it starts itself
```

`test:server` and `test:worker` refuse to run if port 8799 is busy.

## Security notes

- A new server's first account (its owner) needs the `SETUP_CODE` secret, so whoever finds the
  server first can't take it. Each invited account can own a limited number of scores and the
  server holds a limited total.
- Rooms only admit signed-in members of that score. Members are added through invite links, which
  only the owner can create. Owners can turn off links, remove members, and delete scores.
- Sign-in tokens are random and only their SHA-256 is stored. They expire after 180 days.
- Browser requests are only accepted from the site's own pages. The website runs under a strict
  nonce-based CSP.
- The Room relays only `cursor` and `selection` between clients, with only the fields the apps use,
  checked (path points, times, coordinates, anchors, outline and box counts). All other client messages are
  handled by the server or dropped.
- Every edit the Room numbers is kept until a newer saved score contains it, so a client catching up
  never misses one; an edit too big to keep is refused before it gets a number.
- Edits are checked before they get a number (`src/editcheck.js`): XML with numbers the apps can't
  divide by (a zero denominator, a tuplet ratio of 0) or positions outside the staves the edit
  claims is refused, so it is never passed on, stored or replayed.
- Rate limits cover sign-up, sign-in codes and device links, and changes.

Found a security problem? Please report it privately through GitHub's
**Security > Report a vulnerability** on this repository rather than in a public issue.

## License

ploq-server is free software: you can redistribute it and/or modify it under the terms of the
[GNU Affero General Public License version 3](LICENSE) (AGPL-3.0). If you run a modified version
as a service, the AGPL requires you to offer its source code to the people who use it.

The license covers the code, not the Ploq name or logo: see [TRADEMARKS.md](TRADEMARKS.md) for
what you can and can't do with them.

Copyright Ploq, LLC (https://ploq.app).

The Ploq desktop app is separate and is free software under the GNU GPL v3:
[ploq-app](https://github.com/specialith/ploq-app). Ploq is based on MuseScore Studio and is not
affiliated with Muse Group.
