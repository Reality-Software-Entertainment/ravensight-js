# Changelog

## 0.16.0 - 2026-12-05

* Browser bundles build with no warning. Vite 8 and Rolldown warned that
  `node:fs`, `node:path`, `node:os` and `node:crypto` were "externalized for
  browser compatibility", and webpack refused the build. Those modules are
  loaded only on Node paths (the disk queue and screenshot hashing, and
  `node:net` in the pause hook), now through a specifier that is not a
  string literal, which no bundler resolves. Node behaviour is unchanged. A
  test fails if a literal `import('node:...')` comes back, and bundles each
  entry for the browser with esbuild and asserts zero warnings.
* `ignoreRequestStatuses`, default `[]`. 4xx statuses a game expects as part
  of its own flow, such as `[401, 402, 409]` on a REST backend: a request that
  fails with one is never captured, so it is never sent or billed and does
  not use the device caps. Only whole numbers from 400 to 499; any other
  value throws a `TypeError`, because a 5xx or a network failure is always
  captured. With the default every same-site 4xx is still a `warning`.
* `persistQueue` defaults to `false` with `ownSession: false`: a server keeps
  its queue in memory, so its processes do not each write a queue file. An
  explicit `persistQueue: true` still turns the file on. A game client
  keeps the old default, `true`. A server upgraded from 0.15.0 that left a
  queue file under the old default reads it back once, so those events are
  still sent, and deletes it at once.
* `init()` adds `ready`: true when tracking is on and the client can send,
  with its own session open or as a server with `ownSession: false` (reason
  `no_own_session`, a healthy start that older callers printed as a
  warning). Check `ready` rather than `sessionReady`.
* The website event registry (`SITE_PUBLIC_EVENTS`, `dist/site.js` and the
  website event types) now holds only generic studio-website events, the
  public subset of the platform's registry, contract version 4. Removed:
  Ravensight's and RealitySE's own company events (`cta_dashboard_clicked`,
  `cta_docs_clicked`, `sdk_repo_clicked`, `pricing_viewed`,
  `landing_stage_selected`, `ad_school_searched`, `ad_school_picked`,
  `ad_cta_clicked`, `ad_landing_viewed`), the `product` common property,
  and the company-only `play_catalog` and `play_transport` component values.
  Those names now behave like any unregistered name: allowed bare, refused
  with properties. Added: `press_kit_action`, `trailer_played` and
  `wishlist_clicked`. `scripts/site-registry.mjs` copies the subset from the
  platform, and a test compares the two when the platform repository is
  beside this one.

## 0.15.0 - 2026-12-04

* `ownSession: false`, for a server that tracks only for players. `init()`
  checks the settings and starts the flush timer but opens no session for
  the client itself, and resolves `sessionReady: false` with reason
  `no_own_session`. Before, a server client opened an empty session for its
  own device id on every boot: no event, but it showed in the SDK status and
  used one of the game's 60 session creations a minute. `track()`,
  `trackAt()`, the typed events and `joinSession()` then need the player's
  `{ deviceId }` on every call and throw a `TypeError` that says so without
  it; a `deviceId` in the constructor is refused. `identify()`,
  `setDeviceId()`, `resetDeviceId()`, feedback and player reports are refused
  with code `no_own_session`. Automatic error capture is not installed in
  this mode, because a hook cannot tell which player an error belongs to and
  nothing is ever sent under a made-up device: a server reports errors with
  `trackError(options, { deviceId })`, which in this mode never carries a
  trail, so one player's events never appear on another player's error.
  The default, `true`, changes nothing.
* A new entry point, `ravensight/site`: the website tracker on its own
  (`SiteTracker`, `createSiteTracker` and their types), one small file with
  no game client code, as ESM (`dist/site.js`) and CommonJS
  (`dist/site.cjs`). A test proves importing it loads that one file and
  nothing else. `dist/site.js` now exports only those two names. One
  version of the package now serves a game and its website; the README lists
  the three game client options (`captureErrors`, `captureDeadClicks`,
  `persistQueue`) a team upgrading from an older version can turn off.
* Typed website events. `SitePublicEvent` names every registered website
  event, `SiteEventPropertyMap` and `SiteCommonProperties` the properties
  each accepts, and `SiteTracker.track()` rejects an unregistered property,
  or a value outside its list, at compile time. A bare `track(name)` still
  takes any machine name, as at runtime, and the runtime check stays.
  `trackOutcome()` takes only the three outcomes and their own properties.
  The types are generated from the registry the runtime checks against
  (`node scripts/site-types.mjs`), and `npm test` now also compiles a type
  test.

## 0.14.0 - 2026-12-03

* Pause hook: game frames for the playtest. `setPlaytestFrameProvider(fn)`
  registers a function that returns the game's current frame as a PNG
  (`{ width, height, png }`, or `null`), at once or as a promise, for
  example from Electron's `webContents.capturePage()`. With a time handler
  the hello offers `frame`, and the runner sees the game through those
  frames, sent in pieces of 36,864 bytes, so it needs no screen capture
  permission. A provider that gives nothing, throws, gives an image over the
  limits or nothing within 2,000 ms answers no frame. Read only by the local
  runner; nothing is sent to Ravensight. Checked against the `frame`
  section of the shared pause hook vectors.
* Playtest 3D view in the browser: on a page the playtest runner marked as a
  playtest (`window.__RAVENSIGHT_PLAYTEST__` is an object), the view
  provider registered with `setPlaytestViewProvider(fn)` is published as
  `window.__ravensightView3d`, a function answering the encoded view, the
  same checked, rounded and 4 KB capped view the pause hook answers, or
  `null`. A player's page is never marked and gets nothing; the view is
  never sent anywhere. Checked against the `web` section of the shared
  pause hook vectors.
* The playtest pause hook, a new entry point `ravensight/playtest-control`
  for desktop games in Node or Electron. A Ravensight Playtest run can
  freeze the game's clock between the playtester's decisions and run it for
  an exact stretch of game time after each action. JavaScript has no global
  game clock, so the game registers `setPlaytestTimeHandler(fn)` (or reads
  `playtestTimeScale()` each frame); a game without a handler says it has no
  pause capabilities and is played in real time as before. It starts only
  when the runner's three playtest variables are set, never in a browser,
  needs no ingest key, sends nothing to Ravensight, proves both sides with a
  challenge and response that never sends the secret, and always resumes:
  after the pause timeout, on a lost runner or on any malformed line.
  Checked against the shared pause hook vectors and a real loopback runner.
* Pause hook: a timed out pause and a lost runner now end the pause even
  when the game's handler refuses or throws; the `auto_resumed` notice says
  `handler_refused`. A game without a handler sends `pause_mode: "none"`.
* Pause hook: an opt-in 3D view for the playtest. `setPlaytestViewProvider(fn)`
  registers a function that returns the camera, the player and the level
  bounds in metres with Y up (or `null` for no view right now). With a time
  handler the hello offers `view3d`, and a `state` request with
  `view3d: true` answers the view, checked, rounded and capped, or `null`
  when the provider has none or throws. Read only by the local runner that
  launched the game; nothing is sent to Ravensight. Checked against the
  `view3d` section of the shared pause hook vectors.

## 0.13.0 - 2026-11-29

* `samplePositions(getPosition)` and `stopSamplingPositions()`: sampled
  positions for Level heatmaps. `getPosition()` returns `{ x, y, level }` or
  `null`. The SDK samples at the interval the game's settings give
  (`positionSampling.intervalSeconds` on the settings and session answers:
  2, 5, 10, 30 or 60 seconds; absent, 1 or anything else is off) and sends
  each sample as one `rs_position` event with `rs_kind: 'position'`, `rs_x`,
  `rs_y` and `level`. At most 3,600 samples a session, never faster than one
  a second, nothing while inactive or while a page is hidden. A getter that
  throws or returns a bad shape sends nothing and warns once.
* `position` is a known `rs_kind`.

* Scrub contract version 8.
  * A URL's query and fragment no longer stop at `(` or `)`.
  * After every other rule, a last pass finds a URL wherever its scheme
    starts: the scheme is the whole word before `://`, so `1.https://...`,
    `9https://...`, `x_https://...`, a scheme joined to letters outside
    ASCII and a URL inside another URL's path lose their query and any
    `user:password@` too. It only ever removes more than before.
  * An IPv6 address ending in an IPv4 address (`::ffff:1.2.3.4`,
    `::1.2.3.4`) becomes one `[ip]`; short forms such as `::1` and
    `fe80::1` were already scrubbed.
  * `Bearer`, JWT-shaped strings and `gt_` keys use the server's exact
    patterns. The JWT rule skips a segment once it fails there, so a line
    like `-eyJ-eyJ-eyJ...` no longer takes quadratic time.
  * An email address glued right after a scrubbed one (`a@b.com_c@d.com`,
    `a@b.com+c@d.com`) becomes `[email]` too; before, the second kept its
    name. This runs after the other token rules, so it never keeps text
    they scrub.
  * The IPv4-mapped rule runs after the long-run rule, so it can never
    start inside a secret and leave part of it behind. The last URL passes
    never count a space character as part of a scheme.
  * Every rule runs in time linear in its input. A URL rule that could
    rescan a long line from every position is gone; the tests now scrub 51
    adversarial 100,000 character lines, each within 3 seconds.

* Screenshot uploads only go to Ravensight's own file host (or today's
  storage host until the switch), and are refused before sending otherwise.
  The address must start with `https://`, name the host exactly (no port, no
  user name, no look-alike letters) and hold only plain printable characters.
  A refused address sends nothing and fails with `invalid_upload`. Uploads
  never follow a redirect: a redirect is a failed upload (`upload_failed`).
* New exports: `isAllowedUploadUrl(url)`, the same check as a pure function,
  and its built-in lists `UPLOAD_ALLOWED_HOSTS` and
  `UPLOAD_LEGACY_HOST_SHA256`.

## 0.12.2 - 2026-11-28

* Scrub contract version 7. A run of 32 or more letters, digits and
  `+ / = _ -` is now `[token]` unless it is a name or a path.
  * A word part is lowercase, CamelCase or an acronym of up to 6 capitals
    or digits, always under 32 characters. Its digits are one run of at most
    4 at its end (`slot2`, `Level2`, `2026`), and an all-caps part with a
    digit is at most 3 characters (`UE5`, `X86`), so `abc123def456` and
    `AB12` are not words.
  * A name has no digit and no `/`, is made of words, and reads as code: it
    is followed by `(` or ` (`, or comes right after `.` or `::`. A
    digit-free secret (mixed case, base64 with `+` or `=`, or words joined
    by `_` or `-`) is caught, quoted or not.
  * A path has every piece under 32 characters and made of words, and
    starts with `/` or is followed by a real file extension (a dot and 1 to
    6 letters or digits that end there). `ab12cd/ef34gh/...`, a path with an
    opaque id in it and a path after a host name are caught.
  * The cost: a long name with no call or member context, any word part of
    32 or more characters, a request message's path, and a relative folder
    with no extension become `[token]`. Scrubbing wins on doubt.
  * A call is a `(` right after the name or after one space, with no
    combining mark right after the `(`. A path piece has no empty part
    (no doubled, leading or trailing `_` or `-`); a name may.
* A URL loses its userinfo up to the last `@` before the path
  (`user:pa@ss@host`), and a home folder name may be empty
  (`C:\Users\/...` becomes `~/...`), as on the server.
* A Windows home folder is found after any character, so `1C:\Users\ann`
  becomes `1~`, as on the server.
* A `console.error` capture is sent with severity `error`, not `warning`, to
  match the Godot SDK. 4xx requests, failed files and dead clicks stay
  `warning`. Issues already grouped are unchanged; only new events carry the
  new severity.

## 0.12.1 - 2026-11-21

* A page restored from the back-forward cache (the player leaves and comes
  back with the browser's back or forward button) sends `game_started` again,
  and the next `pagehide` sends its own `game_exited`, so starts and exits stay
  paired. Before, the restored page was played with no start, and its exit was
  never sent because the first one already had been. A first load, a plain
  `pageshow`, a client that sent no exit and an opted-out player are unchanged.
* Each restore counts as one more start in your data and as two events on the
  usage meter: the new `game_started`, and the `game_exited` sent when the
  player leaves again.
* Website mode: the short waits for the page token (at most two seconds, then
  the server's minimum hold) use ordinary timers, and the two second timer is
  cleared as soon as the token arrives. Node 22 no longer reports those waits
  as a promise still pending when the event loop ends. Collection is unchanged.
* Website mode: a page view held for its page token is checked again after
  each wait. If the visitor opted out, a privacy signal appeared, the tracker
  was reset or `destroy()` was called in the meantime, the held page view is
  not sent. `optOut()` and `destroy()` end those waits at once, so no timer
  outlives the tracker. The final keepalive flush that `destroy()` starts is
  unchanged.

## 0.12.0 - 2026-11-19

* Add `identify(accountId)` and `resetIdentity()` for games with their own
  login, plus the `isIdentified` getter. Only a salted hash of the id
  (`accountHash`, HMAC-SHA256 keyed with the game's salt from the session
  answer) is sent, with the session token, once per session; the raw id is
  never sent or stored and is held in memory only until the salt is known.
  The hash is stored under `ravensight_identity`. Values that are empty, over
  256 bytes of UTF-8 or contain `@` are refused with a `TypeError` whose
  `code` names the reason. A different account first resets the identity,
  which also switches to a fresh device id; `resetDeviceId()` alone keeps it.
  A failed or refused request is tried again at the next session, never in a
  loop; a 404 or a malformed-hash answer stops identify for the launch, and a
  second `no_session` answer in a row stops it until `resetIdentity()`.
  `stats.identify` counts requests sent and keeps the last failed answer. Without a key or before the opt-in yes nothing is stored or sent, and
  opting out deletes the stored hash. Needs the matching server endpoint
  (`POST /identify`) and the session answer's `identify.salt`.
* Add `setCampaignLink(id)` for apps that learn the campaign link themselves
  (a deep link, universal link, App Link or install referrer carrying
  `rs_link`). It returns `true` for a link id and sends it with the next
  session exactly as the page's `rs_link` is sent: once, cleared only on the
  session's answer, never with a join token or a playtest session, never
  stored. Anything else returns `false` and changes nothing.

## 0.11.0 - 2026-11-19

* Add `trackAt(event, { x, y }, data?, options?)` for Level heatmaps. It sends
  the position as the reserved keys `rs_x` and `rs_y` (world units, y growing
  downward), which win over the same keys in `data`, and otherwise behaves as
  `track()`. A coordinate that is not a finite number sends the event without
  a position and never throws; debug mode warns once per event name.
* `rs_x` and `rs_y` are known reserved keys, so debug mode no longer warns about
  them on `track()`. `trackAt` is on the game client only: the website tracker
  has no world positions.
* Website page views carry a signed page token from the collector, held for the
  collector's minimum before sending, so the server can bill only page views a
  person could have made. A failed token request never blocks collection, and a
  page closing before the minimum sends without it. `pageToken: false` turns it
  off. Needs the matching server endpoint (`GET /site/collect/token`).

## 0.10.0 - 2026-11-18

* Add explicit outcome-only tracking for registered signup and checkout events.
  It records no authentication page, referrer, form contents, attribution,
  heatmap or engagement, and keeps normal consent, privacy and funding controls.
  It requires the matching server context-event contract.
* Website collector requests suppress automatic HTTP referrers, including when
  the embedding page uses a permissive referrer policy.
* Record heatmap clicks before application navigation handlers, so a button that
  changes routes or destroys the tracker retains its click on the originating page.
* Preserve approved public marketing dimensions for school-search outcomes,
  classifications, CTA placements and sanitized campaign tags. Free text, school
  names, account details and arbitrary properties remain excluded. These new
  dimensions require the matching server public-event catalog.

## 0.9.0 - 2026-11-18

* Plain SDK feedback uses one shared event, with an optional stable submission
  ID for explicit retries and a generated ID preserved across session renewal.
  Existing three-argument feedback calls remain supported.

* Add `createSiteTracker` and typed `SiteTracker` browser APIs for website page
  views, SPA navigation, machine-named custom events and optional bounded click
  and scroll summaries. Existing game APIs remain unchanged.
* Website mode uses no cookies, honors opt-in consent, persistent opt-out, DNT
  and GPC, and excludes form controls, editable/private regions, element text,
  IDs and classes. Query strings are stripped except bounded campaign tags.
* Stable event IDs and partial acknowledgements prevent retry charges. Every
  accepted page view, custom event or heatmap summary is one shared-meter
  event. Funding pauses discard queued events; fresh activity may try after a
  one-minute cooldown without billable heartbeat probes or catch-up traffic.
* Website collection recovers from synchronous transport failures and bounds
  both the request and response-body read to ten seconds. Timed-out attempts
  keep their event IDs; late replies cannot change a later queue.
* Add bounded custom properties, first/last campaign attribution, and optional
  active engagement combined with heatmaps in one metered summary. Exit delivery
  preserves conversion events and concurrent additions without duplicate charges.
* A compact browser module uses the same tracker implementation. CommonJS and
  browser-module parity, privacy, retries and existing game APIs are verified
  together.

## 0.8.0 - 2026-11-15

* Campaign links: in a browser, `rs_link` on the landing address (added by a
  Ravensight campaign link that points at a web page) is sent once, as
  `campaignLink` on the first `POST /session` of the page, so the Campaign
  links page can count the players and sessions each link brought. Only a
  24 character link id is read; nothing is stored, the page address is not
  changed, a playtest run and a joined session never send it, and consent and
  opt out apply as to every other field. A server that does not know the field
  ignores it.

## 0.7.0 - 2026-11-06

Follows the server's SDK delivery, ads and attribution, exposure and device
contracts. Needs a Ravensight server that accepts origins, signatures, gzip bodies,
`rs_exposure` and the `rs_ad_*` and `rs_attr_*` keys; the hosted service at
ravensight.io runs one.

### Changes for 0.6.0 games

* The queue is persisted by default: one `localStorage` entry per ingest key in
  a browser, one file per key in Node (`~/.ravensight`, or `queueDir`),
  written atomically and read back at start. Events survive a reload, a crash
  or a lost network. At most 500 events, none older than 89 days.
  `persistQueue: false` restores the in-memory queue.
* `dispose()` keeps what it could not send in the persisted queue for the next
  launch and reports it as `kept`; it is dropped only with
  `persistQueue: false`.
* Event timestamps are unix milliseconds (were seconds).
* Retry waits are multiplied by a random factor between 0.5 and 1 (were plus
  or minus 20 percent). `random: () => 0.5` now gives three quarters of the
  step.
* An explicit `flush()` cuts a backoff wait short. It never cuts a server
  `Retry-After` short, and reports `skipped: 'retry_after'` inside one. The
  flush timer and the 50 event threshold still wait out the backoff.
* A `400` that names an event by `index` drops only that event. Only
  `400 batch_too_large` halves the batch now; any other `400` drops the
  request's events. A `403` on a batch keeps the events and stops sending
  until the next launch (`skipped: 'refused'`). A second `401` in a row waits
  for the backoff. `413` splits, `415` resends once uncompressed, and a `503`
  with `Retry-After` waits exactly that long.
* The error queue rules every SDK shares: gameplay events go ahead of queued
  automatic captures (never inside a batch awaiting an answer; 0.6.0 kept
  arrival order). In a full queue an incoming capture evicts the oldest
  capture, or is dropped when there is none, and never evicts gameplay.
  `trackError` is gameplay. The capture flag is stored with the queue,
  `rs_trail` never is (a restored capture has none), a capture is written to
  storage at once, and `resetDeviceId()` and an opt-out delete persisted
  captures.
* A `413` on a batch halves it as in 0.6.0; only a `400 batch_too_large`
  halves it among the `400` answers.
* Experiment tags follow the exposure contract: a config fetch alone tags
  nothing. The first `getConfig` read in a session sends one `rs_exposure`
  event and tags that session's later events. A well formed `rs_exp_<key>` of
  the game's own is no longer overwritten.

### Added

* Each event remembers the `origin` of the session it was tracked under, and
  an event sent from a later session carries it, so a replayed event is stored
  under its own session, build and platform.
* gzip for request bodies of 1,024 bytes or more.
* Request signing when `POST /session` answers with `signing`: headers on
  ordinary and keepalive sends, the signed body envelope on a beacon. The
  secret is memory only. `signRequest` and `signedBeaconBody` are exported,
  and the shared delivery vectors run in `test/delivery.test.js`.
* The 8,192 byte event check measures as the server does: a typed error's
  message, stack and trail count one byte a character (`eventDataBytes`).
* `trackAd`, `trackAdRevenue`, `microsFromDecimalString`, `microsFromRevenue`,
  `adFormatFrom` and `setAttribution`, sent once per device. UTM parameters
  are read on the first load of a new device id in a browser.
* `device` on `POST /session`: the WebGL renderer in a browser where it is
  available without a prompt, the OS release in Node, or the game's own
  `device` option.

* The README states where the Node queue file lives (the home directory, or
  `queueDir`) and that browser storage cannot be kept out of backups.


## 0.6.0 - 2026-11-06

### Added

* **Automatic error capture**, on by default. Uncaught errors, unhandled
  rejections, failed `fetch` and `XMLHttpRequest` calls to the page's own
  site (5xx and network failures as `error`, 4xx as `warning`), resource
  load failures, `console.error` and dead clicks on buttons become `error`
  events with `rs_source`, `rs_severity`, `rs_message`, optional `rs_stack`
  and `rs_error_type`. A request is sent as method, host and templated path
  only (`POST api.example.com/v1/kickoff/:id 500`), never a query, header
  or body. See "Automatic error capture" in the README.
* Hooks install when a keyed, consented client is made. Up to 5 boot errors
  are held in memory until the first settings or session answer, then sent
  if the game's `errorCapture.enabled` is not false, else discarded. Nothing
  installs without a key or before the opt-in yes; `setEnabled(false)` and
  `dispose()` remove every hook and restore every wrapper still in place.
* Device caps per session: 30 captures, 3 per error, 10 trails, 6 a minute.
  `stats.errorsCaptured` and `stats.errorsCapped` count them. `ERROR_CAPS`
  is exported.
* On-device scrub of every automatic capture (emails, bearer tokens, JWTs,
  `gt_` keys, long token runs with a digit unless they are file paths, IP
  addresses, home folders, URL user info, queries and fragments), exported
  as `scrubText`. Text is cut to 4 times the field's limit before the
  scrub. Manual `trackError` text is unchanged.
* A home folder scrubs as the whole name, spaces included, and
  `C:\Documents and Settings\<name>` is a home folder, with either slash
  (scrub contract 5, vectors 6).
* Dead clicks are off on a page where a canvas covers more than half the
  window.
* `rs_trail`: the last 20 track calls, console lines and navigations, sent
  with an error only when the game's trail switch is on.
* Node: `uncaughtExceptionMonitor` only, exit behaviour unchanged, flush
  best effort.
* Options `captureErrors` (default `true`), `captureDeadClicks` (default
  `true`) and `captureRequestHosts` (default none). Read-only
  `rs.capturingErrors` and `rs.errorCapture` (`{ enabled, trail }`).
* `trackError({ errorType })`, sent as `rs_error_type`, cut to 100
  characters.

### Changed

* A `413` answer to a batch is handled like a `400`: the batch is split and
  the one event still refused is dropped, never resent as is.
* When the queue is full, automatic errors are dropped before gameplay
  events.
* The SDK resolves the page's native `fetch` under its own wrapper, so its
  own requests are never observed. The wrapper returns a promise that
  settles as the original does, so an ignored rejection is still unhandled.

## 0.5.1 (held)

- Add session-start config fetching, scoped persistent/offline caching, ETags, typed fallback getters and an optional readiness callback.
- Add automatic experiment exposure properties to tracked events, scoped to their device and build.
- Respect consent and discard late config responses after shutdown or opt-out.

## 0.5.0

For games whose builds or source anyone can download: a public repository,
a demo, a game jam entry, a web build. A game that passes a key and none of
the new options behaves as on 0.4.2, except for the changes listed first.
See "Public builds" in the README.

### Changes for 0.4.2 games

* A `401` or `403` answer to `GET /settings` or `POST /session` (other than
  `403 tracking_disabled`, the kill switch, and `403 playtest_job_closed`)
  now ends the run instead of stopping only the timer. The queue is
  cleared and counted in `stats.dropped`, nothing is retried, `track()`
  returns `false`, and `init()`, `flush()` and `session()` do not try the
  key again; a new client does. `init()` resolves
  `{ trackingEnabled: false, sessionReady: false, reason: 'invalid_key' }`
  (it said `trackingEnabled: true` before). One console warning is printed,
  with or without `debug`. A batch `401` still means "open a new session"
  and is retried as before.
* Retry waits carry plus or minus 20 percent jitter, so copies of a game
  that lost the network together do not come back together. `Retry-After`
  is still honored exactly, and the 5 minute ceiling holds. A new `random`
  option (default `Math.random`) makes the wait exact in tests: `() => 0.5`
  is the unjittered wait.
* Every event's data gains an `rs_event_id` key, and the queued data is a
  copy of yours: changing your object after `track()` no longer changes the
  queued event. An `rs_event_id` of your own is replaced.
* An event whose data is over 8,192 bytes as JSON (UTF-8, the size the
  server checks; the event name and timestamp are not counted), or that
  cannot be serialized at all, is dropped by `track()`, which returns
  `false`. It counts in `stats.dropped`, sets `stats.lastError` to
  `event_too_large` or `event_not_serializable`, and the first one per
  client prints one console warning. Before, an oversize event was sent and
  split out by the server's `400`, and unserializable data broke the flush.
* `new Ravensight()` with no `ingestKey`, or a blank one, no longer throws.
  It makes an inert client (below). A key that is not a string still throws
  a `TypeError`.

### Added

* **Inert without a key.** No storage writes (not even the `localStorage`
  probe), no request, no timer, no listener and no automatic events.
  `isEnabled()` is `false`, `deviceId` is `null`, every call is a no-op:
  `init()` resolves reason `no_key`, `session()`, `submitFeedback()` and
  `fetchSuggestions()` reject with code `no_key`, `joinSession()` resolves
  `{ joined: false, reason: 'no_key' }`. One console warning, which
  `optional: true` silences.
* **`rs.isEnabled()`**, `true` only while the client is collecting: a key,
  consent, not opted out, not switched off by the server, the key not
  refused, not disposed.
* **`consent: 'opt_in'`** (default `'opt_out'`, the 0.4.2 behavior). Nothing
  happens before the player's yes: no device id, no storage write, no
  settings check, no session, no automatic events, no listeners; events
  tracked before the yes are dropped. `setEnabled(true)` is the yes: it is
  stored as `ravensight_optin` in the same storage the device id uses, the
  device id is made, and an `init()` called before the yes runs then;
  events tracked right after it are queued while the settings check runs.
  `setEnabled(false)` removes the stored yes and keeps the device id
  (`resetDeviceId()` forgets it). `init()` before the yes resolves reason
  `no_consent`. Under a Ravensight Playtest no yes is needed and nothing is
  stored. An unknown `consent` value throws a `TypeError`.
* **`rs.setTrackingEnabled(value)`**, an alias of `setEnabled`, the name the
  LÖVE SDK uses.
* **`distribution`** option: a label of up to 40 characters with no control
  characters, such as `'web-itch'`, sent on `POST /session` as
  `distribution` when set. Anything else throws a `TypeError`.
* **`rs_event_id`** on every event, inside its data: the first 16
  characters of the device id the event is tracked under (characters
  outside `A-Z a-z 0-9 _ -` become `_`), the client's start time in hex, an
  8 hex character nonce made once per client from `crypto.getRandomValues`,
  and a counter. It matches `^[A-Za-z0-9_-]{1,64}$`. A resend after a
  failure, a session refresh, a `400` split or the page hide flush carries
  the same id, and so do events sent under a joined session.
* **`rs.flushOnHidden(offset?)`**, the public form of `_flushOnHidden`. It
  sends one batch by keepalive or beacon for a page going away and never
  resends the batch in flight: it uses the larger of `offset` and the SDK's
  own in-flight count. `_flushOnHidden(offset)` is kept.
* `MAX_EVENT_BYTES` (8192) is exported. `MemoryStorage` gains `removeItem`.
* `init()` calls made while one is running share its promise.

### Compatibility

* TypeScript: `ingestKey` is optional, `deviceId` and
  `SetDeviceIdResult.previousId` are `string | null`, and `InitReason`,
  `JoinResult` and the `session()` codes gain `no_key` and `no_consent`.
* The LÖVE bridge's `rs.flushOnHidden(inflight)` call is now served by the
  public method; older SDKs fall back to `_flushOnHidden`.
* There is still no saved queue in this SDK: events not sent before a page
  closes are lost, as before, so `rs_event_id` protects resends within a
  page's life.

### Added

* Typed event helpers `rs.trackPurchase`, `rs.trackResource`,
  `rs.trackProgression` and `rs.trackError`. Each builds the reserved `rs_`
  properties and calls `rs.track()`, so delivery is unchanged. Reserved keys
  win over `data`, `event` overrides the default event name, and bad input is
  passed through for the server to flag. TypeScript declarations included.
* Opt-in performance sampling, `performance: true`. In a browser the SDK
  samples the frame rate once per second, keeps at most 600 samples and sends
  one `health` event per session on `pagehide`. Nothing is sent without a
  sample.
* The session request now carries `sdk: "js/<version>"`.

### Changed

* `RS_KINDS` also lists `purchase`, `resource`, `progression`, `error` and
  `health`, and the debug reserved-key check knows every typed key. It still
  warns on `rs_invalid`, which only the server writes.

## 0.4.2

### Changed

* `rs.joinSession(token, { deviceId }?)` is idempotent per device id. Joining
  the same token again for the same id does nothing and resolves
  `{ joined: false, reason: 'already_joined' }`, so a game server no longer
  needs its own list of joined tokens. A different token for the same id
  replaces the join as before.
* `joinSession` now returns a promise. It opens the session at once, bounded
  by the request timeout, and resolves `{ joined: true, synthetic }`, where
  `synthetic` is the server's `true` or `false` for a persona account, or
  `null` when the server did not say. It never rejects after argument
  checks: a refused token or a failed open resolves `{ joined: false, reason }`.
  Code that ignored the old `undefined` return keeps working.

### Added

* `rs.isSynthetic(deviceId?)` answers `true`, `false` or `null` for the
  session joined for that id, so a game server can read it instead of
  trusting a flag the client sends.

## 0.4.1

### Added

* `rs.session(deviceId?)` returns a promise for `{ token, expiresAt }` that
  resolves once the device's session is open, opening it if needed. Use it to
  hand the browser's session to your server without polling `rs.sessionToken`.
  It rejects with an error whose `code` is the init reason.
* `rs.sessionTokenFor(deviceId?)` returns a device's cached session token, or
  `null`, synchronously.

## 0.4.0

The browser SDK now sends the same two lifecycle events as the LÖVE SDK, so
dashboards that cover both platforms count sessions the same way.

### Breaking

* New option `autoEvents` (default `true`). In a browser the client queues
  `game_started` at construction (only when enabled) and `game_exited` on the
  first `pagehide`, flushed with keepalive. Never sent from Node. Games that
  already track `game_started` themselves should pass `autoEvents: false` or
  remove their call, or sessions will count twice.

### Fixed

* `init()` on a client that is opted out (`enabled: false`) no longer reads the
  settings or opens a session. It makes no network call and returns the reason
  `disabled`.

### Upgrading from 0.3.0

Delete your own `rs.track('game_started')` or pass `autoEvents: false`,
otherwise every browser session counts twice.

### Docs

* README: "Automatic events", "Telling players" (consent copy and an opt-out
  toggle example) and a comparison table with the LÖVE SDK.

## 0.3.0

One client can now speak for many players, `init()` says why a session is
not ready, and a refused key no longer retries forever.

### Breaking

* `setDeviceId(id)` no longer flushes or waits. It switches at once, stores
  the id and resolves with `{ previousId, queuedUnderPreviousId }`. Events
  queued before the switch keep the id they were tracked under and drain
  later under that id's own session, which stays cached. In 0.2.0 they were
  flushed first, and any that could not be sent moved to the new id.
  `resetDeviceId()` follows the same rules and still resolves with the new id.
* `dispose()` accounting: the last keepalive or beacon request in a browser
  carries only the run of events at the head of the queue that share one
  device id, because one request is one session. Events queued under other
  ids that the bounded flush could not send are counted as dropped.
* `sessionToken` and `sessionExpiresAt` are read only views of the current
  device id's session. Assigning to them throws a `TypeError`.
* `rs.queue` items carry a `deviceId` field. It is stripped before sending:
  the server stamps the device id from the session.

### Added

* `track(event, data, { deviceId })` sends one event as another device, with
  its own session, so one Node client serves many players.
* `maxSessions` option (default 64): sessions are cached per device id and
  the least recently used is dropped past the cap, never the current id or
  one still opening. `stats.sessionsEvicted` counts them.
* `rs.joinSession(token, { deviceId })` joins a session opened elsewhere,
  normally the browser's `rs.sessionToken`, so server side events share the
  player's analytics session. A refused join token falls back to a plain
  session.
* `init()` resolves with `reason`: `invalid_key`, `tracking_disabled`,
  `offline`, `rate_limited`, `session_failed`, or `null` when the session is
  ready.
* `stats.lastError` is `{ code, status, at }` for the last failed session,
  settings or batch request.
* `RS_KINDS`, the four values the reserved `rs_kind` property accepts. With
  `debug: true`, `track()` warns once per event and key about an `rs_kind`
  outside it or an `rs_` key Ravensight does not read.
* Ravensight Playtest support: a token left by the playtest runner in
  `window.__RAVENSIGHT_PLAYTEST__` or `localStorage` `ravensight.playtest`
  is sent on `POST /session` as
  `X-Ravensight-Playtest`. `rs.isPlaytest` reports it.

### Changed

* A flush sends one device per request: the leading run of events sharing
  the head's device id, up to 50. A `401` re opens only that device's
  session.
* A refused ingest key (`401`, or a `403` other than `tracking_disabled`)
  stops the flush timer and the 50 event auto flush. `track()` keeps
  queueing up to `maxQueueSize`; `flush()` and `init()` try again, and the
  first session that opens restarts the timer. With `debug: true` it warns
  once.
* A `403 tracking_disabled` from `POST /session` switches tracking off
  locally, the same as the kill switch read from `GET /settings`.
* Under a playtest no device id is read from or written to storage, and a
  `403 playtest_job_closed` stops the client for good.

## 0.2.0

First release on npm: `npm install ravensight`.

### Changed

* `dispose()` is now `async dispose({ flush = true, timeoutMs = 2000 })` and
  flushes the queue before shutting down. In a browser, whatever a timed out
  flush leaves goes out in one last keepalive or beacon request. It resolves
  with `{ sent, dropped }`. Events in a request that timed out are counted
  as dropped and never re sent, so nothing arrives twice. `{ flush: false }`
  keeps the 0.1.0 behavior of discarding the queue.
* The page-hide flush never re sends a batch that is still in flight, so a
  batch aborted by a real unload can be lost rather than duplicated. A batch
  whose response is lost, from a network error or a `5xx` after the server
  already stored it, can still be sent again on the next flush.
* `submitFeedback` rejects a category outside `FEEDBACK_CATEGORIES` with
  `invalid_category`, and a rating that is not an integer from 1 to 5 with
  `invalid_rating`, before any request is made. `null`, `undefined` and `''`
  still mean "not given" for both. A rating of `0` used to be silently left
  out and is now rejected, and a string rating such as `'4'`, which 0.1.0
  coerced to a number, is now rejected too.
* TypeScript: `category` is typed as the `FeedbackCategory` union, so a caller
  passing a plain `string` needs that type or a cast.

### Added

* `setDeviceId(id)` changes the device id after construction. Queued events
  are flushed under the old session first, then the next flush opens a new
  session for the new id. A session already opening under the old id is
  waited out first. `resetDeviceId()` switches to a fresh random id.
* `FEEDBACK_CATEGORIES`: `bug`, `suggestion`, `complaint`, `praise`,
  `playtest`, `other`.
* README sections on running one client per player on a Node server, and on
  how the dashboard reads your events.

### Fixed

* The README and the `chooseUnloadTransport` comment said the beacon fallback
  puts the session token in the query string. It goes in the JSON body as
  `sessionToken`, which is what the code has always done.

## 0.1.0

Initial release, installable from git.

## Unreleased (held)

- Add opt-in game-canvas screenshot capture and prepared Player Reports with
  bounded image upload, explicit processing status, cancellation, and stable
  retry identity. Submitted screenshots appear in the Player reports inbox.
