# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# zwave-service - Raspberry Pi Z-Wave controller (monorepo)

## Project Overview

An npm-workspaces monorepo containing a Fastify REST service that drives an Aeotec
Z-Stick 10 Pro Z-Wave controller via the [zwave-js](https://zwave-js.io) driver, plus
a React web client to manage it. The service provides device inclusion/exclusion,
device listing, on/off/dim control of switches and dimmers, and grouping of devices
into rooms and scenes. It ships as a **single Docker image** (the service serves both
the REST API and the web UI) designed to run on a Raspberry Pi 4 (Ubuntu 24.x, ARM64).

## Monorepo Layout

npm workspaces (`packages/*`), built in dependency order by the root scripts:

- **`packages/contracts`** (`@zwave-service/contracts`) — the single source of truth
  for API types (`src/zwaveTypes.ts`), imported by both the service and the web client.
- **`packages/service`** (`@zwave-service/service`) — the Fastify service (this is
  where all the prior `src/**` lives now).
- **`packages/web`** (`@zwave-service/web`) — Vite + React web client. Imports types
  from contracts (Vite aliases `@zwave-service/contracts` to its source).

Build tooling (`docker/`, `configs/imageConfig.json`, root `.scripts/dockerBuild.cjs`,
`eslint.config.mjs`) stays at the repo root.

## Architecture Overview

### Core Components (in `packages/service/src`)

1. **Fastify Server Composition** (`composeServer.ts`)
   - Config plugin registers first (provides `server.config`)
   - Services autoload from `services/` (provides `server.zwaveService` and `server.store`)
   - Routes autoload from `routes/`, prefixed with `/api/v1`
   - Web-client plugin registers last (serves the built SPA, see below)
   - `pluginTimeout` is 60s to allow for the Z-Wave driver start / controller interview

2. **Z-Wave Controller** (`services/zwaveController.ts`)
   - Plain class wrapping the `zwave-js` `Driver`
   - Loads or generates S2/S0 (and Long Range) security keys from `${zwaveStorage}/securityKeys.json`
   - Owns inclusion/exclusion, device discovery, and Binary/Multilevel Switch control.
     Switch commands go through `node.setValue` on `targetValue` (**not** the CC API's
     `set()`): setValue runs zwave-js's value hooks, which optimistically update the
     cached `currentValue` and schedule a verification poll. `describeNode` reads that
     cache, so the CC API left `GET /devices` reporting stale on/off state for devices
     that don't send unsolicited reports.
   - Maps device REST levels (0-100) to Z-Wave Multilevel Switch levels (0-99)
   - Also: device rename (`node.name`), rich state (Meter/statistics/etc. in
     `describeNode`), lifeline health check, Configuration CC read/write
     (`describeConfigParam` + `listConfigParams`/`setConfigParam`), and mesh
     maintenance (re-interview via `node.refreshInfo`; route rebuild via
     `controller.rebuildNodeRoutes`/`beginRebuildingRoutes`)
   - `wireNodeEvents` handles `ready`/`dead`, and `value added`/`value updated` of a
     switch's `currentValue`, which `onDeviceState()` listeners are told (the events route)

3. **Z-Wave Service** (`services/zwave.ts`)
   - `fastify-plugin` decorating `server.zwaveService`
   - Wraps the controller and returns the common `IServiceResponse` envelope
   - Registers an `onClose` hook to destroy the driver on shutdown

4. **Scheduler** (`services/scheduler.ts` + `services/schedule.ts`)
   - `scheduler.ts` is a `fastify-plugin` that ticks every 1s, planning/firing scenes
     that have one or more `schedules`. It re-reads the in-memory scene list each tick,
     so create/update/delete need no change hooks; the JSON of a scene's whole
     `schedules` array is its signature, and any edit re-plans every entry. Each schedule
     has its own next-run; when any is due the scene fires once via
     `zwaveService.applyScene`, and only the due entries are re-planned.
   - `schedule.ts` (named exports only) holds `computeNextRun` / `validateSchedule` /
     `getGeoLocation`. Solar times come from `suncalc`. All math is local-time.

5. **Network Health** (`services/networkHealth.ts`)
   - `fastify-plugin` decorating `server.networkHealth`. Samples driver telemetry every
     30s into a ring buffer (~30 min) and folds controller traffic, per-device
     reliability/latency/signal and the RF noise floor into ONE 0-100 score, a
     `HealthState`, a plain-language `headline` and ranked `factors`
   - The scoring (`computeHealth`, `nodeHealthState`, `trafficErrorRate`,
     `nodeDropRate`) is exported and pure, so it can be exercised without a live driver
   - A background **sweep** pings the least-recently-measured mains-powered device every
     60s (never sleeping/battery ones), so idle devices still produce readings —
     passive stats alone leave most nodes unmeasured. The ping updates `lastSeen`, so
     the rotation needs no cursor
   - Keeps a rolling `samples` series (~2h) of score/noise/errorRate/messagesPerMinute/
     responseMs for the chart, and publishes `sweep` (active + last result) so the UI can
     show the sweep working around the mesh
   - Thresholds answer "is it working?", not "is it ideal?": reliability (drops,
     timeouts, silence) leads, and weak signal alone never makes a device Poor — a
     Z-Wave receiver works to ~-95 dBm and 40 kbps routes are normal for older gear.
     Low-headroom devices are reported but barely scored. Every factor carries a
     `suggestion`, and `advice` says "Nothing to do" when that is the truth
   - `state` is only Good when no factor scores ≥10, so the badge can't read "healthy"
     while the headline names a struggling device

6. **Room/Scene Store** (`services/store.ts`)
   - `fastify-plugin` decorating `server.store`
   - Persists rooms and scenes as JSON in the storage volume (`rooms.json`, `scenes.json`)
   - Atomic writes (temp file + rename)

7. **Configuration** (`plugins/config.ts`)
   - `env-schema` over `./configs/${NODE_ENV}.env` + `process.env`
   - Ensures the storage directory exists; decorates `server.config`

8. **Web Client serving** (`plugins/webClient.ts`)
   - `@fastify/static` serves the built SPA from `webClientRoot` (default `/app/web`)
     at `/`, with a SPA fallback (non-API GETs return `index.html`; `/api/*` stays JSON)
   - Skipped if no `index.html` is found there, so local dev stays API-only while the
     web client runs from the Vite dev server
   - Touch behavior is centralized in `packages/web/src/press.ts` (installed once from
     `App`): it adds a **subtle** `.is-pressed` highlight (~140ms minimum) on pointerdown
     and drops it once the finger travels >10px. It deliberately does **not** drive
     activation — the browser's click does, so a drag that starts on a button scrolls the
     page and never fires it. Buttons use `touch-action: manipulation` (sliders `pan-y`).
     Plain `<button>` elements pick this up — no per-button wiring.
   - Transient results are toasts (`src/Toast.tsx`), not banners: they rise above the
     bottom nav, auto-dismiss (3s / 7s for errors) and fade, and take no layout space.
     A persistent *state* notice (inclusion active) is still an inline `.banner`.
   - Each panel header carries a kebab `ActionMenu` (`panels/ActionMenu.tsx`) instead of a
     prominent "New …" button; per-view actions collect there.
   - The **Dashboard is the home view**; Devices / Rooms / Scenes / **Health** are
     reached from a fixed **bottom nav bar** (`.bottom-nav` in `App.tsx`), not top tabs.
   - `App` owns the polled state (devices, rooms, scenes, scene status, health) on one
     5s interval and passes it down; panels don't fetch their own.
   - Card colour means status: an accent left edge at rest, amber/red only when that
     card needs attention (only Health has a state, so only Health ever deviates).
   - Dashboard cards and scene tiles are **one per row at every width** (`.dash-grid` /
     `.scene-tiles` are single-column) — the same rhythm as the device list, rather than
     a masonry that reflows with the window.
   - Dashboard cards are read-only roll-ups: no per-tile navigation (the bottom bar
     covers that) and no controls (room tiles report state; the Rooms view switches
     things). Deliberately fixed-height rather than per-device lists: devices-at-a-glance + total power; a **health** summary (state + responding
     count + a link into the Health view); one toggle tile per
     room (tap = all off if any are on, else all on); and a schedule timeline strip with
     recent runs behind a "now" marker and planned runs ahead of it.
   - Mesh maintenance (route rebuild, device-DB update, re-interview unidentified) lives
     in `panels/Maintenance.tsx` as a `useMaintenance` hook: the actions hang off the
     Devices menu, and anything in flight renders in a `MaintenanceStatus` strip under
     the header. These belong in a dedicated settings view eventually.
   - **Health** is its own view (`panels/HealthPanel.tsx`), built to be glanced at:
     framed SVG chart (noise floor / errors / response time, each scaled to its own
     range), then every device as a tappable dot — the one being swept is ringed and
     pulses while its ping is in flight, tapping one pins its readings — then that
     device's meters (signal against the usable range with the mesh median marked, route
     rate as segments, reply rate). All advisory prose (advice, factors, raw readings)
     sits below the instruments in labelled blocks (What to do / Why / Readings) —
     out of the way but in plain sight.
     `HealthSummaryCard` is the dashboard's one-line version of the same data.
   - The Devices view filters through `panels/FilterMenu.tsx`: a fixed checkbox dropdown
     (the option set never changes — only the counts beside it do), OR within a group and
     AND across groups. Controls that rearrange themselves under the user are a
     deliberate non-goal here.
   - The Scenes view is activation-first: scenes are grouped under their room label
     (`groupScenesByRoom`; `roomId` is only a label, so unlabelled scenes group last) and
     each tile *is* the Activate button, showing the name plus one meta line. The device
     list, schedule rules, run times and Edit/Delete sit behind a per-tile details toggle.

9. **JSON body parser** (`plugins/jsonBodyParser.ts`, named export)
   - Replaces Fastify's default JSON parser so an empty body with
     `content-type: application/json` parses to `{}` instead of erroring. Route schemas
     still decide validity; malformed JSON is still a 400.

## Plugin Registration Flow

1. Config plugin (`server.config`)
2. Services via autoload (`server.zwaveService`, `server.store`) — ordered by `fastify-plugin` `dependencies`
3. Routes via autoload — declare service `dependencies` so they register after services

Helper classes (e.g. `zwaveController.ts`) use **named exports only** (no default
export) so `@fastify/autoload` skips them — only files whose default export is a
plugin are registered.

## Models & Schemas

- API types live in `packages/contracts/src/zwaveTypes.ts` (import-free so schema
  generation is clean). `packages/contracts/src/index.ts` re-exports them; both the
  service and the web client import from `@zwave-service/contracts`.
- `npm run build:schemas -w @zwave-service/service` generates a JSON schema per
  `export interface` **from the contracts types** into
  `packages/service/src/models/schemas/` using `ts-json-schema-generator`.
- `packages/service/src/models/index.ts` re-exports the contracts types and the
  local schemas. It **strips the top-level `$id`** from each schema so the same
  schema can be compiled inline on multiple routes without ajv reporting a duplicate id.
- **After changing `zwaveTypes.ts`, rebuild:** `npm run build:contracts` then
  `npm run build:service` (which regenerates schemas first). The root `npm run build`
  does the whole chain in order.

## Development Commands

```bash
npm install              # installs all workspaces
npm run build            # contracts -> schemas -> service -> web (dependency order)
npm run build:service    # contracts -> schemas -> service (skip web)
npm run build:web        # contracts -> web
npm run lint             # eslint over service + contracts (web excluded)
npm run clean            # clean all workspace build artifacts
npm run dev:service      # run the service locally (needs a Z-Stick)
npm run dev:web          # Vite dev server, proxies /api -> localhost:9094
npm run dockerbuild      # build (and push) the multi-arch image
```

## Configuration (env)

- `LOG_LEVEL` (default `info`) — read straight from `process.env`, **not** via the
  config schema: the logger is built before the config plugin registers, so
  `LOG_LEVEL` in `configs/*.env` does not reach it (`server.config.env.LOG_LEVEL`
  still reports that file's value)
- `LOG_FORMAT` — `json` gives one JSON object per line for a log collector. Unset
  (the default, including in the image) gives one readable coloured line per entry
- `PORT` (default `9094`)
- `zwaveStorage` (default `/rpi-zwave/data`) — network cache, keys, rooms/scenes
- `zwaveSerialPort` (default `/dev/ttyACM0`)
- `webClientRoot` (default `/app/web`) — dir of the built SPA to serve; if it has no
  `index.html` the service runs API-only
- `TZ` — **must be set** for scheduling; schedules use local wall-clock time (UTC otherwise)
- `zwaveLatitude` / `zwaveLongitude` — read straight from `process.env` (like the
  security keys, not via the config schema); only needed for sunrise/sunset schedules
- Optional key overrides: `ZWAVE_S0_LEGACY_KEY`, `ZWAVE_S2_UNAUTHENTICATED_KEY`,
  `ZWAVE_S2_AUTHENTICATED_KEY`, `ZWAVE_S2_ACCESS_CONTROL_KEY`,
  `ZWAVE_LR_S2_AUTHENTICATED_KEY`, `ZWAVE_LR_S2_ACCESS_CONTROL_KEY`

## API Endpoints

Prefix `/api/v1`. Envelope: `{ succeeded, statusCode, message, data? }`.

- `GET /health`
- `POST /inclusion/start` `{ strategy?, secure?, pin? }` (`secure: false` forces insecure/no-S2 inclusion, overriding `strategy`), `POST /inclusion/stop`
- `POST /exclusion/start`, `POST /exclusion/stop`
- `GET /devices`, `GET /devices/:nodeId`. Both answer from the zwave-js cache;
  `GET /devices/:nodeId?refresh=true` asks the device for its switch state first
  (`readDevice` → `node.pollValue` on `currentValue`), for a caller that needs the
  state as it is now (a wall press on a device that never reports). It costs a radio
  exchange and fails (500) when the device does not answer, so keep it out of polling.
- `GET /events` — a server-sent event stream (`text/event-stream`, `routes/events.ts`)
  of what changes, so a client need not poll. One event: `device`, with an
  `IDeviceStateEvent` (`{ nodeId, on, level? }`), sent when the cached on/off state
  or level of a switch or dimmer changes, whatever changed it (a command, the
  device's own report, a verification poll); a repeat of the same state is sent
  once. Changes only: read `GET /devices` for the current state on connecting. A
  comment line every 20 s keeps the stream alive; open streams are ended at shutdown
- `PUT /devices/:nodeId` `{ name }` — rename a device; the name is stored in the
  zwave-js network cache (not on the device), so it survives restarts with the storage
  volume. Empty string clears it (UI falls back to `Node <id>`).
- `POST /devices/:nodeId/control` `{ action: on|off|dim, level? }`
- `GET /devices/:nodeId/config` — Configuration CC parameters as `IDeviceConfigParam[]`
  (parameter/bitmask, label, description, current value, min/max/default, unit,
  options, allowManualEntry, readOnly, advanced). Names/ranges/options come from the
  zwave-js device database, so they are device-specific (e.g. Jasco dimmer ramp rate).
  Values are read from the network cache; `[]` if the device has no Configuration CC.
- `PUT /devices/:nodeId/config` `{ parameter, bitmask?, value }` — set one parameter via
  `node.setValue`; returns the re-read `IDeviceConfigParam`. Read-only params are rejected.
- `POST /devices/:nodeId/health-check` — active lifeline health check (rating 0-10 + latency/rssi)
- `POST /devices/:nodeId/refresh` — re-interview the node (`node.refreshInfo`, background;
  fixes an "unknown"/unidentified device and re-reads its config). Returns 202.
- `POST /devices/:nodeId/rebuild-routes` — rebuild one node's routes (`controller.rebuildNodeRoutes`)
- `POST /rebuild-routes` — start a network-wide route rebuild (`beginRebuildingRoutes`,
  long-running, sequenced by zwave-js); `GET /rebuild-routes` → `IRebuildRoutesStatus`
  (`{ active, total, done, failed, skipped, pending }`); `POST /rebuild-routes/stop` cancels.
  Static paths, matched ahead of `/devices/:nodeId`.
- `POST /config-db/check` → `IConfigDbStatus { updateAvailable, version? }` and
  `POST /config-db/install` — refresh the zwave-js device-config database at runtime
  (`Driver.checkForConfigUpdates`/`installConfigUpdate`; needs `deviceConfigExternalDir`,
  set to `${zwaveStorage}/config`). Lets a device whose model wasn't in the bundled DB
  identify + get named config params; **re-interview the device after installing** to
  apply it. `GET /devices` items also expose raw `manufacturerId`/`productType`/`productId`
  (hex) — present once interviewed even when `manufacturer`/`product` are null.
- `GET /devices` items are capability-gated rich state: on/level/targetLevel, firmwareVersion,
  securityClass, `power` (Meter CC), `link` (passive mesh stats: rssi/hops/rtt/lastSeen), `battery`.
  Read in `zwaveController.describeNode`; the health check calls `node.checkLifelineHealth`.
- `GET /network/health` → `INetworkHealth` — composite 0-100 score + state + headline +
  ranked factors + score trend + per-device health, from `server.networkHealth`'s latest
  sample (a cheap read however often the UI polls).
- `GET|POST /rooms`, `GET|PUT|DELETE /rooms/:roomId`, `POST /rooms/:roomId/control`
- `GET|POST /scenes`, `GET|PUT|DELETE /scenes/:sceneId`, `POST /scenes/:sceneId/activate`
  - Scene shape: `{ id, name, roomId?, schedules?: ISchedule[], devices: [{ deviceId, action: on|off|dim, level? }] }`
  - A scene's `devices` can span **any** rooms (or none) — the service never scoped
    scenes to a room. `roomId` is an **optional organizational label** only (a catch-all
    like `House.Off` has none); the web editor offers every device grouped by room.
  - There is **no manual/scheduled mode**: every scene is always manually activatable.
    `schedules` is an optional list — each entry independently fires the scene (e.g.
    90 min before sunset **and** 60 min before sunrise). The route rejects any invalid
    entry (400, naming its index) rather than letting it silently never fire.
- `GET /scenes/status` — runtime `[{ sceneId, nextRun?, lastRun?, lastResult? }]` for
  every scene. `nextRun` is the **soonest** upcoming run across the scene's schedules
  (scheduler's in-memory plan); `lastRun`/`lastResult` come from the persisted run
  record (both manual and scheduled activations record one). Static route, matched
  ahead of `/scenes/:sceneId`.
  - Run records persist to `sceneRuns.json` in the storage volume, kept off `IScene`
    so the stored scene stays a pure user shape. Writes are throttled (≤ once/30s per
    store) and flushed on shutdown; the in-memory value is authoritative.

## Hardware Requirements

- Aeotec Z-Stick 10 Pro on a serial port (default `/dev/ttyACM0`; prefer a stable
  `/dev/serial/by-id/...` path)
- Controllable Z-Wave switches (Binary Switch CC) and dimmers (Multilevel Switch CC)

## Docker Build System

- Single multi-stage, multi-arch build (`docker/Dockerfile`, `linux/amd64` +
  `linux/arm64`): build stage installs all workspaces and runs the root `build`
  (contracts → schemas → service → web) + `lint`; slim runtime copies the pruned
  `node_modules` (keeping the contracts workspace symlink), `packages/service/dist`
  + `configs`, `packages/contracts/dist`, and `packages/web/dist` → `/app/web`.
  Entrypoint is `packages/service/dist/index.js`. Uses the multi-arch
  `node:22-bookworm` base so buildx selects the right arch per platform.
- No compiler/python toolchain needed: the only native dep
  (`@serialport/bindings-cpp`, via zwave-js) installs a prebuilt N-API binary
  (`linux-x64` / `linux-arm64`) through `node-gyp-build`.
- **Publishing is a GitHub Actions job**, `.github/workflows/publish-image.yml`, not a
  laptop task. It authenticates with the run's `GITHUB_TOKEN` (`permissions: packages:
  write`), so there is no personal access token to store or rotate. The procedure, its
  guards and the branch-protection bypass it relies on are in `docs/releasing.md`.
  Two ways in:
  - **pushing a `v*` tag is the release** — publishes `:<version>` and moves `:latest`.
    The workflow fails before building if the tag disagrees with any `package.json`, so
    a tag can't name a version the image doesn't contain. Tag with
    **`.scripts/incVersion.sh`** (`patch|minor|major` or `--version x.y.z`, plus
    `--commit`/`--tag`/`--push`), which bumps all four manifests, refreshes
    `package-lock.json` (`npm ci` rejects a lockfile that disagrees with them, so
    skipping it would break the Docker build rather than the script), commits, tags and
    pushes as one step. It refuses to tag off `main`, to reuse an existing tag, or to
    start from manifests already out of step.
  - `gh workflow run publish-image.yml --ref <branch>` — rebuilds **that branch** at its
    `package.json` version and **does not** move `:latest`; the build/push/pull-on-the-
    tablet loop needs the work neither merged nor tagged.
  Releases used to be inferred from a push to `main` whose version had no image yet.
  That read intent out of the registry instead of from the author, and it cost two bugs:
  a merge that skipped every job while reporting success, and `:latest` stranded on
  1.4.0 for six releases. A tag states the intent, so nothing is inferred.
  Each arch builds on a **native runner** (`ubuntu-latest` / `ubuntu-24.04-arm`, free
  because the repo is public) and pushes untagged by digest; a merge job binds the two
  digests under the version tag. The image build *is* the verification — its build
  stage runs `npm run build` and `npm run lint`.
- `.scripts/dockerBuild.cjs` (`npm run dockerbuild`) still works for a local build,
  driven by `configs/imageConfig.json` — the workflow reads that file for the image name
  and takes the version from the tag. A multi-platform `arch` (comma-separated) triggers `--push`
  (no local `--load`) and requires a `docker-container` buildx builder **and** a
  `docker login ghcr.io` with a `write:packages` token. Prefer the workflow.
- Image: `ghcr.io/sseiber/zwave-service`, **public**, so every pull (the Pi included) is
  anonymous — there is no registry credential on any deployment host. The runtime stage
  carries `org.opencontainers.image.source`, which links the package to this repo on
  GHCR. Public visibility is also what lets the workflow push: GHCR denies a run token
  the manifest *read* a push performs on a private package it was not explicitly granted.
- Runtime user `zwaveuser` is in the `dialout` group for serial access

## Important Implementation Details

- ES modules throughout (`"type": "module"`)
- Strict TypeScript with null checks
- `{ tags: [Name] }` structured logging; `exMessage()` for safe error strings.
  `logging.ts` owns the logger: `loggerOptions()` is pretty-by-default (it used to key
  off `NODE_ENV`, so the image — the only place this really runs — was the one place the
  log was unreadable), and `QuietRequestLogController` replaces Fastify's two-lines-per-
  request pair with a single warn line for requests that actually failed. It subclasses
  `LogController` rather than setting `disableRequestLogging`, which is deprecated in
  Fastify 5 and also silences `defaultErrorLog`, costing a 500 its stack trace.
- The service fails fast if the Z-Wave driver cannot start (e.g. stick missing)
- Individual device operations throw until the controller interview completes
  (`server.zwaveService` guards on driver readiness)

## Deployment

- `setup/deployment/docker-compose.yml` passes the Z-Stick device through and
  mounts a named volume at `/rpi-zwave/data`
