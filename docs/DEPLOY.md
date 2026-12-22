# Deploying Hoenn Battle Royale

Two things run in production: the **site** on Vercel (the shell, the patch and its
sidecars) and the **relay** on Railway. They deploy separately. Everything here runs from
the repo root in **Git Bash** (not the MSYS2 shell: it has no node), from a machine that
has the retail ROM at `C:/Users/cam95/Downloads/Pokemon - Emerald Version (U).gba`.

Check what is live first:

```bash
curl -s https://hoenn-battle-royale.vercel.app/patch/br-version.json
```

`romSha1` is the ROM the site hands out; the version line on the page shows its first
seven characters (`rom b37cbc1`). If yours differs from what you just built, the site is
behind.

## The site (Vercel)

1. **Build the ROM** (agbcc, the release compiler; never `make modern` for a release), in
   the MSYS2 UCRT64 shell:

   ```bash
   MSYSTEM=UCRT64 CHERE_INVOKING=1 /c/msys64/usr/bin/bash.exe -lc 'cd "/c/Users/cam95/Documents/Github/hoenn-battle-royale" && make -j8'
   ```

   Skip this when only `web/` changed: the ROM on disk is still the one the site serves.

2. **Sidecars and the patch**, from Git Bash. This writes `br-symbols.json`,
   `br-version.json` and `hoenn-br.bps` into `web/public/patch/`:

   ```bash
   bash tools/br/dev-patch.sh pokeemerald.map "C:/Users/cam95/Downloads/Pokemon - Emerald Version (U).gba"
   ```

   The patch comes from `tools/br/make-patch.sh`, the same script CI runs for a tag:
   flips at a pinned commit (`tools/br/flips.sh`; the first run clones and builds it in
   the MSYS2 shell, about 15 s), then `tools/br/make-bps.ts` applies it with the page's
   own decoder and refuses it unless retail + patch is this ROM byte for byte and the
   file is under 2 MB. Expect about 0.7 MB. A patch near 10 MB is shifted retail ROM,
   which is what the old same-offset encoder shipped until 2026-09-24.

   Run it after committing, so `br-version.json` names the commit that is going out;
   `release-web.sh` refuses sidecars stamped at any other commit (a build of uncommitted
   changes is stamped `<sha>-dirty`) and a tree with uncommitted changes.

3. **Deploy**:

   ```bash
   bash tools/br/release-web.sh --prod
   ```

   It refuses to publish unless the sidecars and the patch match the ROM on disk and the
   patch is under the ceiling, deploys from the repo
   root (the Vercel project's Root Directory is `web`), and then checks the live site
   serves the three patch files, names this build's `romSha1` and **404s the ROM**
   (`tools/br/verify-site.sh`, which a tag's CI runs too). `live: https://hoenn-battle-royale.vercel.app`
   at the end means it worked.

4. **Prove it** against the real site, with a stock ROM, the way a player arrives:

   ```bash
   cd web && HBR_BASE_ROM="C:/Users/cam95/Downloads/Pokemon - Emerald Version (U).gba" HBR_LIVE_URL="https://hoenn-battle-royale.vercel.app" npx playwright test e2e/live.spec.ts e2e/live-room.spec.ts
   ```

If the Vercel CLI asks you to log in: `npx vercel login`. The project is
`hoenn-battle-royale` in the team `campavaos-projects`. A phone that shows an old version
after a deploy: open the site with `#fresh` on the URL once (drops the service worker and
its caches).

## The emulator core

`web/public/emu/` (mgba.js, mgba.wasm, mgba.d.ts) is tracked and goes out with the shell.
It is thenick775's `feature/wasm` at `tools/br/mgba-wasm/COMMIT` plus
`tools/br/mgba-wasm/hbr-exports.patch` (the EWRAM pointers, since POK-319 the picture
past the LCD, and since POK-329 the sprite window it is drawn with), built by
`tools/br/mgba-wasm/build.sh`. The tracked files are what the site serves and what the
e2e boots; nothing in CI replaces them. CI's `wasm` job runs the same script on every
push and fails ("wasm core drift") unless its sha256s are the tracked ones. When the
patch changes, rebuild in WSL and copy the output in before deploying:

```bash
wsl.exe -e bash -lc 'source ~/emsdk/emsdk_env.sh && cd /mnt/c/Users/cam95/Documents/Github/hoenn-battle-royale && bash tools/br/mgba-wasm/build.sh ~/hbr-mgba-build && cp ~/hbr-mgba-build/build-wasm/wasm/{mgba.js,mgba.wasm,mgba.d.ts,mgba.wasm.map} web/public/emu/'
```

The patch is edited in the WSL tree at `~/mgba-wasm`, which keeps it as uncommitted
changes: `git diff` there is the patch file. Build with the script, not in that tree's
`build-wasm`: mGBA stamps the checkout's git state into the core (the branch, the commit
count, a tag at HEAD), so the same source in a differently shaped clone is different
bytes. The script's fresh depth-1 checkout is the shape CI builds, and it reproduced the
tracked core byte for byte on 2026-09-25. It needs emcc 6.0.5 and refuses any other, and
it wipes only a new, empty or earlier build.sh directory, never `~/mgba-wasm`.

### The core, the patch and the page are one release (POK-329)

The picture past the LCD takes all three: the ROM declares the band it feeds
(`gBrFieldView`, `include/br/br_field.h`), the core draws it (`_brSetViewport`, and
`_brSetSpriteBand` for the sprite window), and the page reads the declaration out of the
patched image and asks the core for the part its layout shows (`web/src/field.ts` romBand
and askBand). `release-web.sh --prod` sends `web/public/emu/`, `web/public/patch/` and the
shell out in one Vercel deployment, so a deploy never splits them: rebuild the core first
when `hbr-exports.patch` changed (above), and the patch when the ROM did (step 2).

A player can still end up with a mix -- the service worker keeps what a visit loaded
(POK-246), and a phone left open across a deploy runs the old page -- and every mix falls
back to a picture that is right, only smaller. The page checks what it has, never a
version number:

| What the player has | What they see |
|---|---|
| a ROM without `gBrFieldView` (a patch from before 2026-09-27) | the legacy band, 256x256 (0/40/16/56, window 40/56): POK-319's picture |
| a core without `_brSetSpriteBand` | no more band than the sprite window, 256x256, drawn as POK-319's core drew it |
| a core without `_brSetViewport` | the LCD alone; the page's still fills the rest (POK-317) |
| a page from before POK-329 | it asks for 0/40/16/56 and no window: POK-319's picture on any ROM |

On a portrait phone the current three draw 256x496; a desktop, or a phone on its side,
asks for the sprite window only (256x256), since its picture fills the box's height. The
band is sized when a game loads, so a phone turned after it booted keeps its boot's band
until PLAY AGAIN, and the page's still shows past it.

## The relay (Railway)

Only when `relay/` changed. A relay deploy restarts it and **drops every room**, so do it
when nobody is playing (`/play.html` shows who is on) and wait until
`https://hoenn-relay-production.up.railway.app/health` says `"locked":0`, no match running.

```bash
cd relay && railway up --detach
```

`relay/` is linked to the Railway project `kanto-br-relay`, environment `production`,
service `hoenn-relay`. If the link is gone (`railway status` says so):

```bash
cd relay && railway link --project 34e1da0b-5125-40be-9954-d90fafa3e156 --environment production --service hoenn-relay
```

If the CLI is not logged in: `railway login`. The relay's address is hardcoded in the shell
(`DEFAULT_RELAY_URL` in `web/spike-b/main.ts`, `wss://hoenn-relay-production.up.railway.app`),
so no env var is needed. Watch it come up:

```bash
railway logs
```

The relay simulates its bots' fights and hands watchers the logs (`docs/DESIGN.md`). To turn that
off with no code change, set `WORLD_SIM_BOTS=0` in its Railway variables: bot fights go back to a
trainer's page, on its hidden ROM, one at a time.

The relay's test suite is `cd relay && node --test`. Both sides of a link battle must run
the same build, and the relay gates rooms on the sha1 of the ROM each tab runs and on
`br-version.json`'s `protocol` (POK-330 #3), so a relay that raises `minProtocol` needs the
site deployed first.

## On its own (auto-release.yml)

`.github/workflows/auto-release.yml` ships the branch's head without being asked. It runs when
a BR CI run on `hoenn-battle-royale` ends and every 15 minutes, holds no runner while it waits,
and dispatches BR CI when all of these are true:

- something other than docs changed since the highest tag;
- the head's tree has both green stamps (below);
- no release is running, and this commit has not failed twice already (a red run stays red
  for someone to read; the next commit starts again);
- `/health` says `"locked":0`, and `"world":0` too if `relay/`, `web/spike-b/shared/` or the ROM
  changed since the highest tag (`tools/br/release-needs-empty.sh`) and the live relay does not
  drain (no `"drains":true`; see **The relay drains** below). `locked` is only the old
  rooms: a match of the game itself is on `/world`, whose connected trainers are `world`. A
  site deploy that changes none of those can't touch a running match, so it goes out with
  people on. No answer counts as no.

The version is the next patch after the highest tag. It is read at dispatch and the tag is
made only once the release job's gates pass, so a run that fails early leaves no hole and no
commit bumps a version. `AUTO_RELEASE=off` (Settings -> Variables -> Actions) stops it. An
open tab holds `world` at 1 or more, so a release that has to ask it can wait a long time:
dispatch by hand with `ignore_match` to go anyway.

### Reusing a green run

The `green` job uploads a stamp named after the **git tree** a run tested: `green-checks-<tree>`
(guards, wasm, web, relay and the whole e2e) and `green-rom-<tree>` (the ROM's sha1, once every
driver passed). They last 14 days. A squash merge onto a base that has not moved since the
PR's run has that run's tree. A run where any test passed only on a retry earns no
`green-checks`, so the next run on that tree replays the e2e: only a clean first-try pass is
reused. So:

- the **push** skips whatever is stamped. A PR with `rom=false` stamps only the checks, so its
  push still builds and drives the ROM. A base that moved means a new tree and the whole suite;
- a **release** skips the same jobs but always builds the agbcc ROM and patch, runs `pret`, and
  fails if the ROM's sha1 is not the stamped one. No stamp, or `full` on the dispatch, replays
  everything as before. The run's summary names the run it reused.

| when it fails | what happened | what to do |
|---|---|---|
| before `release` (a build, `pret`, the ROM's sha1) | nothing published | read the run; `full` if the toolchain moved |
| `No match is live`, after 30 minutes | nothing published | auto-release tries once more |
| after the tag (the site, `verify-site.sh`, the relay) | tag and GitHub release exist; the old site or relay may still be live | dispatch the same version on the same commit; a later release also deploys the relay if the last green release predates its change |

A failed run is the only signal: nothing rolls the site back. `play-firefox` is outside the
gate, so a red one can follow a good deploy.

### The relay drains (2026-11-16)

A relay deploy used to end every match: the world lives in the relay's memory. Now the old relay
drains. Railway sends it SIGTERM once the new one is up and holds off SIGKILL for
`drainingSeconds` (30 minutes, set on the service from `relay/.railway/railway.ts`, below). The new relay takes every new socket. The
old one keeps playing the matches under way, closes every other room at once (its phones
reconnect, land on the new relay, and their `again` opens the room there under the same code),
moves each match's room the same way when it ends, and exits when the last one has, or after
`BR_DRAIN_SECS` (1500). So a release needs no empty world, only no old-protocol `locked` room.
A page whose world bundle changed is told to reload (`old`) when it moves, between matches.
`/health` says `"drains":true` on a relay that does this, and `"draining":true` while it does.
The first deploy of a relay that drains still replaces one that doesn't, so that one waited.

**Until 2026-11-23 it never did.** Railway starts the relay with `npm run start`, and npm ran
node under `sh -c`, which never passed the SIGTERM on: npm exited ("npm error signal SIGTERM")
3 to 10 seconds after it, node with it, no `SIGTERM: draining` line ever logged. Every deploy cut
its matches short and left every room's Discord post up for good. `relay/package.json`'s start
is `exec node ...` now (node is npm's own child; `discord.test.js` holds it there). After a
relay deploy, the old deployment's logs should say `SIGTERM: draining`.

### The relay's Railway settings (2026-11-18)

`relay/.railway/railway.ts` is the Railway project's settings as code (Railway's Infrastructure
as Code; it replaced `relay/railway.json`, which Railway stops reading on 2026-12-01). Railway does
not read it on a deploy: the settings live on the service, so the release's `railway up` needs
nothing from it. Change a setting by editing the file and, from `relay/` with a local
`railway login` and `railway link` to `hoenn-relay`, running

    npm --prefix .railway ci
    railway config plan      # must list only the change you meant
    railway config apply --yes

The file is the WHOLE project, `kanto-br-relay`, which also holds Kanto BR's relay (service
`relay`). A service, variable or setting left out of it is one `apply` deletes or resets, so read
the plan before applying. **`apply` redeploys the service** (2026-11-18, deploy f2164d35), so
check `/health` shows no live match first. The deploy records the value: `railway deployment list
--json` has `meta.serviceManifest.deploy.drainingSeconds` (1800); `drains:true` in `/health` is
hardcoded and proves nothing about it. Two traps from the migration: `railway config migrate` dropped
`drainingSeconds` (its file had no deploy settings at all), and `railway config pull` writes
Kanto's TCP proxy as `networking: { tcpProxies: ... }`, which the engine reads back as no
networking; `tcp: [7790]` is the form that plans clean. On Windows in Git Bash, run the CLI as
`_="$EXE" "$EXE" config plan` with `EXE` the full path to `railway.exe`: the SDK checks the CLI's
version by running `$_`, which Git Bash sets to npm's shell shim, and fails with "requires Railway
CLI 5.42.1 or newer" otherwise.

### The Discord (2026-11-21)

`tools/br/discord-setup.mjs` laid out the community server Cam made (channels, the Mod role,
AutoMod, the welcome post, a permanent invite). It runs again safely, and needs a bot token
(`~/.hbr-discord-token`) only while it runs. It writes its three webhook URLs to
`~/.hbr-discord.json`. Each one is a secret, so none of them goes in the repo:

- `rooms` is the relay's `DISCORD_ROOMS_WEBHOOK` (relay/discord.js). Set it with
  `railway variable set DISCORD_ROOMS_WEBHOOK --stdin --service hoenn-relay --skip-deploys`
  (the URL on stdin, not the command line), so it takes effect at the next release, not mid-match. `.railway/railway.ts` `preserve()`s it.
- `releases` is the repo secret `DISCORD_RELEASES_WEBHOOK`, which the release job's last step posts
  to. A release without it posts nothing and still passes.
- `playNight` (made by `tools/br/discord-webhook.mjs hoenn-find-a-match "Play night" playNight`,
  2026-12-21) is the repo secret `DISCORD_PLAYNIGHT_WEBHOOK`. `.github/workflows/play-night.yml`
  posts the weekly play window with it, Monday 7 to 10 pm ET; the window is `WINDOW` in
  `tools/br/play-night.mjs` and nowhere else. Without the secret, nothing is posted.

## By tag (CI does all of the above)

```bash
git tag -a v0.2.0 -m "what changed, in a sentence or two"
git push origin v0.2.0
```

Or, from a phone: GitHub → Releases → Draft a new release, a new tag on
`hoenn-battle-royale`, Publish. The tag starts the same run, and the release job puts the
patch on the release you published (your notes stay) instead of making its own.

Or with no tag at all: GitHub → Actions → BR CI → Run workflow, branch
`hoenn-battle-royale`, a `version` (`v0.2.2`) and an optional note. This is how a Claude
session ships, since it can't push tags but can dispatch a workflow (the GitHub MCP's
`actions_run_trigger`, `run_workflow`, `ci.yml`, ref `hoenn-battle-royale`, inputs
`{version, notes}`). The run is the tag's run; once everything is green the release job
tags the commit it built and carries on as below. The tag it pushes starts no second run.
If a deploy fails after the tag, dispatch the same version on the same commit again: a tag
that already names the commit goes through, one naming any other commit stops the run.
A dispatch is a release like any other: the release job waits for the relay to show no old-
protocol match, and no players only if the live relay does not drain (`ignore_match` skips
that). A `relay/` change since the last release that finished replaces the relay, which drains
(above).

`.github/workflows/ci.yml`'s `release` job builds the ROM with agbcc, diffs it against
the baseline pret build into the BPS (no retail ROM needed), attaches the patch and its
sidecars to a GitHub release with the tag's message as the note, deploys the site, and
redeploys the relay only if `relay/` changed since the previous tag. The shell is named
after the tag (`shell 0.2.0` on the version line).

**The first tag has no previous tag**, so `git describe` finds nothing to diff against and
the relay step redeploys the relay whatever changed -- and a relay deploy drops every
room. Push the first tag only while
`https://hoenn-relay-production.up.railway.app/health` says `"rooms":0`, the same as a
relay deploy by hand. Every tag after it compares against the one before.

Two repo secrets make it fully automatic (GitHub → Settings → Secrets → Actions). Players'
FEEDBACK notes (POK-428) need none: play-log.yml files them as issues on this repo, labelled
`player feedback`, with its own token (`issues: write`), so the repo's Issues must stay on.

| secret | from | without it |
|---|---|---|
| `VERCEL_TOKEN` | Vercel → Account Settings → Tokens | the site step warns and skips; run `release-web.sh --prod` by hand |
| `RAILWAY_PROJECT_TOKEN` | Railway → `kanto-br-relay` → Settings → Tokens, environment `production` (set 2026-09-25) | the relay step falls back to `RAILWAY_TOKEN`, and warns and skips without either; `railway up` by hand |

The relay step hands the project token to the CLI as `RAILWAY_TOKEN`, which names its own
project and environment, so it deploys with `railway up --service hoenn-relay` and no
`railway link`. The play log (`.github/workflows/play-log.yml`) reads the relay's logs with
the same secret. `RAILWAY_TOKEN`, an account token set 2026-09-18, is only the fallback for
both: Railway answers it with Not Authorized for this project.

## What must never happen

The ROM is never published: not in a release asset, not on the site, not in git.
`.vercelignore`, `vite.config.ts`'s `br-drop-roms` and `web/scripts/no-rom.mjs` each keep
it out on their own, and `release-web.sh` fails the deploy if `/patch/pokeemerald.gba`
answers anything but 404. If you ever see a 200 there, take the deployment down in the
Vercel dashboard before anything else.
