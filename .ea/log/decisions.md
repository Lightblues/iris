# Decisions

Settled trade-offs, append-only, newest at the bottom. To reverse one, add an entry that names it and set the old one's status to `superseded by D0xx`. Entries written before the 2026-11-06 format change keep their one-paragraph prose under **Decision**, alternatives and rationale included.

## D001. Patches for fixes, one minor per planned round

**Date**: 2026-10-29
**Status**: active

**Decision**: Fixes and small improvements ship as patches on the current minor. A minor version (0.7, 0.8, …) is one planned round of refactoring or new capability from the roadmap and is released once, when the round is done. Alternative rejected: a minor per theme (docs, relay, UI), which inflates versions for work that belongs together.

## D002. Refactor by module, no rewrite

**Date**: 2026-10-29
**Status**: active

**Decision**: The sync, relay, and server code is recent and covered by tests; the debt is breadth (ten side-panel tabs, a 700-line settings page) and leftovers from retired pieces. Review module by module, delete dead code, split oversized files, keep tests green at each step. Alternative rejected: a rewrite of the extension shell, which would reset working behavior (per-tab sessions, side-panel workarounds) for no gain the positioning review has not yet justified.

## D003. Secondary tools stay, not developed

**Date**: 2026-10-29
**Status**: active

**Decision**: Bookmarks, Reading list, Notes, and Tracing stay behind the "More" menu: kept working, bugs fixed, no new features. The FAB, the command palette, and the side panel are all entry points in use and stay. Development effort goes to the agent and the relay.

## D004. Users as schema only

**Date**: 2026-10-29
**Status**: active

**Decision**: 0.7 adds a `users` table and per-user credentials on the server, with every record already keyed by `user_id`. No sign-up, no billing; a Google sign-in, invite only, may come later on the same schema. Alternative rejected: building login now, for a tool that is personal and shared privately at most.

## D005. Settings grouped by task; localhost relay and MCP parked under Developer

**Date**: 2026-10-30
**Status**: active

**Decision**: Settings follow `log/2026-10-29-settings-layout.md`: a status strip, then Model, Tools, This browser (not synced), Pages, and a collapsed Developer section. The localhost ea-tools relay and the MCP endpoint move to Developer and stay unused; they are tested and improved only when a need appears. Alternative rejected: deleting them now, which would have to be rebuilt if a local agent needs them.

## D006. Two jobs: the page agent and the relay

**Date**: 2026-10-30
**Status**: narrowed by D013

**Decision**: Iris has two jobs: the side-panel agent on the current page, and the relay through which outside agents use the same tool catalog. Everything else is an entry point or a thin tool kept working (D003). Capture is no longer a pillar of its own; it stays local and leaves through the relay exports. The keep / fold / drop verdicts in `log/2026-10-30-positioning-review.md` are accepted as written: drops go to iris-025, folds and the agent-experience items (AX-1 to AX-10) become 0.7 item 4 issues. Alternative rejected: keeping "sensor" as a second product line, which justified surfaces (Tabs, tab heuristics, duplicate relay methods) that neither job needs.

## D007. Settings resolve by per-field edit time

**Date**: 2026-10-30
**Status**: active

**Decision**: Each setting carries the time a person last edited it, and settings are always pushed without a base so the server keeps the later edit. On 2026-10-28 a stale panel wrote defaults back over the API key: its push had a matching base, so it fast-forwarded although nobody had edited the key. Trade-off: settings become last-writer-wins by device clock, so a clock far ahead can win a race; settings are edited rarely and by one person, so this is accepted. Alternative rejected: a server-side rule for settings, which would leave the client sending push time as edit time.

## D008. Rolling beta for testing between releases

**Date**: 2026-10-30
**Status**: active

**Decision**: Every extension change pushed to `main` is built by CI into a rolling `beta` pre-release (manifest version `<package version>.<run number>`, `version_name` `<version>-beta.<run> (<sha>)`). The user's Mac runs `install.sh beta --watch`: a launchd job installs a new beta within five minutes and Iris reloads itself, so agents change code and the user tests the same build a release would ship, with no setup per change. Releases stay as D001 says. Alternatives not taken now: a browser sandbox (AGS) or headless runs for UI judgement, which cannot replace the user's own logged-in browser; they remain for automated checks (iris-029).

## D009. Shared settings move by backup and restore

**Date**: 2026-10-31
**Status**: active

**Decision**: A browser uploads a setting only after someone edited it there, or after Settings → "Save to other browsers". A field never edited is not uploaded, and the shared copy replaces it locally, so a new browser gets the model, key, and base URL without its defaults overwriting them. "Load from other browsers" drops the local edit times and takes the shared copy. Alternative rejected: last-write-wins on every field including untouched defaults, which is what put the OpenRouter defaults in front of the saved configuration.

## D010. The Tabs view stays, for a mirror of the other browsers' tabs

**Date**: 2026-11-06
**Status**: active

**Decision**: Amends D006, which folded the Tabs view and named it a candidate to drop. The view stays: Other devices shows the open tabs that the user's other browsers share through the Iris server, by device and window, and a click opens the tab here. Each browser shares its own snapshot by default (Settings → This browser → Share open tabs, not synced); incognito windows are never shared, and there is no intranet or never-share filter, because the user reaches the intranet from home too. Groups show only as a label: all the user's browsers are in one Google account, so Chrome already syncs saved groups. Send to device, parking tab sets, a full-page view, and access for outside agents are not built. Built as a small test of having this in Iris (iris-033). Chrome's own Tabs from other devices also works here (one Google account), but it lives in Chrome's history page. Alternative not taken now: the full model with send and park in `log/2026-11-06-tabs-across-devices.md`.

## D011. A page outline as the one reading aid on the page

**Date**: 2026-11-07
**Status**: active

**Decision**: Amends D006 and the "maintain only" rule for page enhancements. Iris draws a table of contents on long pages: a rail of ticks at the right edge, a floating card on hover or `Cmd+Shift+K`, built from the page's headings or, on ChatGPT, DeepSeek and Gemini, from the user's prompts; per-site opt-out under Settings → Pages (`log/2026-11-07-page-toc.md`). It is allowed because it shares the agent's page reading (`lib/outline.ts` also feeds `read_page`'s card) and adds no storage or sync beyond one setting; other reading aids need the same justification. Shipped as a 0.6.x patch. Alternatives rejected: a side-panel tab, which narrows the page and takes the agent's place; both surfaces, two UIs for one list.

## D012. No API key test button

**Date**: 2026-11-17
**Status**: active

**Decision**: Settings does not get a button that tests the API key. Filling the key already fetches the model list from `/v1/models`, which is the check. Alternative rejected: a separate test button that calls the same endpoint.

## D013. The relay reads logged-in browsers; an agent browser is driven over CDP

**Date**: 2026-11-14
**Status**: active

**Decision**: Narrows D006. Iris is the assistant of the user's own browser. The relay stays for reading pages in his logged-in browsers (sonar `browser_*`). The browser set aside for agents, on xh-mini-m1, is driven over CDP by standard tools (Playwright, browser-use, chrome-devtools-mcp), not by growing the relay; Iris still runs there so `browser_*` keeps working. AX-9 is re-scoped to that: keep `browser.fetch` as the read path and stop it stealing focus, and drop leftover unprefixed aliases. Folding control methods into a relay that drives tabs, clicks, and typing is out of scope. Alternative rejected: one relay that both reads the user's browsers and drives the agent browser.

## D014. A passkey assertion is a read login for the web

**Date**: 2026-11-24
**Status**: active

**Decision**: On the web routes (`/auth/me`, `/devices`, `/status`, `/call`), a signed `X-Gate-Assertion` for `iris.easonsi.site` whose owner is `eason` is user `me` at read level. The installed iOS PWA keeps its own cookies, so it cannot reuse a Safari session; the gate header is on every request and nothing is stored. Control, export, and the extension keep their keys. `X-Gate-Owner` alone is not trusted. The public key is pinned in `services/iris.env`. Alternative rejected: a long-lived cookie set at the gate, which would be a second credential to store and revoke.

## D015. A capture is raw fields sent to intake; Iris stores nothing

**Date**: 2026-12-01
**Status**: active

**Decision**: Saving a page or a selected passage posts intake's capture body (url, optional title, selection, note, kind, `source: iris`, capturedAt) from the agent view; Recent is intake's own `GET /api/capture?source=iris&limit=20`. The hop is the relay socket the extension already keeps open: the side panel asks the background, which sends `capture.save` / `capture.list` as `{v,id,method,params}` frames next to `sync.push` and `sync.pull`, and the server's hub calls intake at `http://127.0.0.1:33025` (`INTAKE_URL` overrides) with `INTAKE_CAPTURE_KEY` from its own environment. `src/lib/intakeCapture.ts` is the only builder of the path, the bearer header and the JSON. Iris keeps no record: no table, no HTTP capture route, and the old notes, bookmarks, highlights and `iris_knowledge` stay unused. A missing key or a relay that is not connected answers "intake capture is not configured" without a fetch. Alternatives rejected: an HTTP route on the server (the passkey gate answers 401 `login required` to a bearer before the request arrives, so the route is unreachable); putting the intake key in the extension, where it would be committed or synced; calling the public intake host directly, which the gate rejects; writing captures into Iris first and syncing later, which revives the store the capture is meant to leave.
