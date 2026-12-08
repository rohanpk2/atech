# Dashboard polish for the multi-board SDK delivery: design

Date: 2026-12-08. Project: `atech-ble-ota-demos`. Scope: the two dashboards (`demo1-custom-gatt/web`,
`demo2-bleota-library/web`), their shared modules (`web-shared/`) and the docs that describe them.
Nothing in the backend (`builder/`) or the C++ library (`shared/AtechSync`) changes.

## 1. Intent

The platform now connects boards over ESP-NOW, Wi-Fi LAN and Bluetooth LE, plans multi-board
projects from one prompt, builds one application per board and deploys to the group with
verification. The dashboard still presents all of that as a card under the single-board builder,
with a `<select>` for the connection and `<select>`s for the boards. For the final delivery the
dashboard must present two modes of equal rank, make the connection choice and the boards
visible, show the plan as a picture, show what happens on every board, say plainly what has been
verified by software and what has been validated on hardware, and point developers at the SDK.

The owner's brief, verbatim where it decides something: "Introduce top-level Single board and
Multi-board project modes. Make multi-board projects a first-class feature rather than a card at the
bottom of the page. Replace the transport dropdown with four selection cards: Auto, ESP-NOW, Wi-Fi
LAN and Bluetooth LE. Populate supported transports dynamically from the existing transport registry.
Add physical board assignment cards with online status, device identity and project role. Add a
visual topology preview after planning. Display per-board compilation, deployment and connectivity
status. Simplify all technical copy. Add a Developer SDK section linking to the AtechSync
documentation, public API reference and three example applications. Clearly distinguish automated
software verification from physical hardware validation. Verify that the production frontend and
backend both support Bluetooth LE. Preserve existing design tokens and functionality. Keep the
interface minimal, professional and developer-focused. No unnecessary animations, decorative elements
or unrelated features."

## 2. Goals, non-goals, anti-goals

Goals: the eleven bullets above, on both dashboards, with the existing functionality intact (every
flow the jsdom tests exercise today still works, under new selectors where the markup changes).

Non-goals: no backend route, planner, group deployment or library change; no new transport; no
change to the single-board builder's behaviour (its copy may be trimmed); no change to the hosted
frontend's build or proxy; no new dependency.

Anti-goals (a failure even if it works): decoration (icons, shadows, gradients, illustrations,
entrance animations); a second colour system; code shown on screen in the project flow; copy that
names internals (manifest, revision, GATT, NimBLE, UDP) where a plain word exists; a Bluetooth
deployment method (Bluetooth never carries firmware; the demo tests pin `methodBle` absent).

## 3. Constraints

- Design tokens are the ones in `demo1-custom-gatt/web/styles.css` `:root` (identical in demo2):
  `--bg`, `--surface`, `--border`, `--border-strong`, `--text`, `--muted`, `--faint`, `--ink`,
  `--working*`, `--green*`, `--red*`, `--amber*`, `--radius`, `--radius-sm`, `--mono`. No new colour
  values. New rules go in `web-shared/builder.css`, which both pages load.
- Primitives reused as they are: `.card`, `.card-head`, `.badge`, `.btn`, `.state`, `.hint`, `.note`,
  `.chip`, `.progress`, `.disclosure`, `.facts`, `.steps-flow`/`.step`/`.step-marker`, `.methods`/`.method`.
- Both pages keep the same markup for the shared regions (the structure test compares ids across
  the two pages). Page-specific parts (the Advanced cards) do not change.
- Rules the existing tests pin and this work keeps: no em dash anywhere in HTML, JS or CSS; every id
  the shared modules address through `$('id')` is listed in `web-shared/atech-builder.test.js`
  `KNOWN_IDS` and present in both pages; the projects module calls the backend only through the
  builder's `api()`, polls (no EventSource), opens no dialog, shows no code; a backend that answers
  404 on `/api/projects` keeps every multi-board element hidden and logs nothing about it;
  `/shared/atech-projects.js` loads before `/shared/atech-builder.js`; `methodWifi` then
  `methodHotspot` remain the only deployment method cards; the hotspot copy pins (`ATECH-&lt;suffix&gt;`,
  `http://192.168.4.1`, "hold the physical **BOOT** button for about 3 seconds", "does not upload over
  the hotspot", "Join this network", `href="install.html"`, "Board connections", demo2's "gb88")
  stay; `sdkDocsLink` stays in both headers.
- The hosted dashboard is served unchanged from these files by Vercel; nothing may need a build step.
- Accessibility floor: visible focus (the existing `:focus-visible` rule), `aria-pressed` on every
  card that acts as a toggle, `role="progressbar"` with values on every bar, the SVG topology carries a
  `<title>` and an `aria-label`, text never conveyed by colour alone (every coloured dot or chip has a
  word next to it), the layout works at 360 px wide, and `prefers-reduced-motion` already disables
  the bar animations.

## 4. The page

One column, 720 px, as today. From the top:

1. Top bar: unchanged (brand, backend status, Bluetooth status, USB install, SDK docs).
2. Intro: `h1` "Build firmware for your boards"; one line beneath that changes with the mode
   (`#introLine`): single, "Connect a board, describe what it should do, and deploy."; multi,
   "Describe what two or more boards should do together. The planner proposes the boards, each one
   gets its own application, and you deploy to all of them at once."
3. Mode switch (`#modeSwitch`, `role="group"`, `aria-label="Mode"`): two buttons, `#modeSingle`
   "Single board" and `#modeMulti` "Multi-board project", `aria-pressed` on the active one. It is a
   segmented control in the page's own idiom: one bordered pill, the active segment filled with
   `--ink` and white text like `.btn.primary`, the other plain. (decision) The multi segment is
   `disabled` until the backend has answered `/api/projects`; on 404 the whole switch is hidden and
   the page is the single-board page it is today. The mode is kept per browser in
   `localStorage` (`atechMode<demo>`), and `location.hash` `#multi-board` or `#single-board` wins
   over the stored value so a mode can be linked. `document.body.dataset.mode` carries the mode.
4. The single-board flow: the existing three steps, now wrapped as `<ol id="singleFlow" class="steps-flow">`,
   hidden in multi mode. Nothing inside changes except copy (section 9).
5. The multi-board flow (`#projectsPanel`, hidden in single mode and on a 404 backend): a project
   head and a four-step rail (section 5).
6. Developer SDK (`#sdkPanel`, a card, visible in both modes): section 7.
7. Advanced and Activity disclosures: unchanged.

Why a rail for the multi-board flow: the content is a sequence (describe, review, assign, deploy),
so the numbered markers carry information, and the two modes then read as the same kind of thing.

## 5. The multi-board flow

### Project head

`<div class="project-head">`: `<h2 id="projectTitle">` reads "New project" until a plan names it, then
the plan's name; `#projectBadge` beside it is the project's one badge: Idle, Planning, Plan ready,
Refused, Building, Build failed, Built, Deploying, Verifying, Verified, Failed, Cancelled,
Interrupted. (decision: one badge at the head, because the four steps are one project; the step
markers show where the work is.) Beneath, `#projectList`: the existing projects as `.project-item`
buttons ("Doorbell: 2 versions, version 2 on the boards"), with a "Projects" heading only when there
is at least one; clicking one adopts it as today.

### Step markers

`#projectStepDescribe`, `#projectStepPlan`, `#projectStepAssign`, `#projectStepDeploy`, each a
`li.step` with `data-state` todo, active or done, computed after every render:

- describe: done once a plan exists (`state.manifest`), active otherwise;
- plan: done once a project exists (`state.project`), active once a plan exists;
- assign: done when every role has a board, active once a project exists;
- deploy: done when the latest group deployment succeeded for the current version, active once
  every build is ready and every role has a board.

### Step 1, "Describe the project"

`#projectPrompt` (textarea, placeholder "Two boards. Pressing the button on the first toggles the LED
on the second."). Beneath it the connection cards, `#projectTransports` (`role="group"`,
`aria-label="Boards talk over"`), a grid of `.method` cards, four columns at desktop (`.methods.four`),
two at 900 px, one at 600 px: first "Auto" (`data-transport=""`): "The planner picks the connection
from your request." Then one card per entry the registry returns from `/api/transports`, in the
registry's order, `data-transport=<id>`, `strong` = name, `small` = summary followed by "Up to N
boards." and, when `requiresWifi`, "Needs Wi-Fi." The three entries today are ESP-NOW, Wi-Fi LAN and
Bluetooth LE; a fourth registry entry would get a card with no dashboard change, and a missing one
gets none. If the registry route fails, the cards are Auto and ESP-NOW (the default the planner
would pick). `aria-pressed` and `.selected` mark the chosen card; Auto is chosen at mount.
(decision) The card's one-line description comes from a small table in the dashboard keyed by
transport id, in plain words: ESP-NOW, "Boards talk directly over the radio. No router."; Wi-Fi LAN,
"Boards talk over the Wi-Fi network they share."; Bluetooth LE, "Boards talk over Bluetooth, one
connecting to the other."; an id the table does not know shows the registry's own `summary`. The
facts on the card (name, board limit, whether Wi-Fi is needed) always come from the registry.
`#projectTransportHint` below says, for a chosen transport, "<name> needs <requirements joined by
'; '>. <whenToUse>", the registry's own words, because the requirements are the backend's statement
of what a connection needs and the dashboard must not paraphrase them into something it cannot
promise; the anti-goal on internal words applies to the dashboard's copy, not to these two fields.
For Auto the hint reads "The planner picks the connection from your request (ESP-NOW unless the
request asks for the Wi-Fi network or Bluetooth). Choose one to insist on it."
The plan request carries `transport` only when a card other than Auto is chosen (as today).
Actions: `#projectPlan` "Plan the project" (secondary). `#projectStatus` beneath for what is happening.
Editing the prompt after a plan clears the plan (as today).

### Step 2, "Review the plan"

`#projectPreview` (hidden until a plan exists): `#projectPreviewName` ("Doorbell: a button board
rings a light board over ESP-NOW."), then the topology (`#projectTopology`), then the boards
(`#projectPreviewBoards`, one `.project-board` row per planned board: role, description, hardware
chips, "Board 1 of 2, Demo 1, over ESP-NOW"), then the contract (`#projectPreviewContract`: "Shared
state" table key/type/written by/read by, "Events" table event/from/to, or "The boards share nothing:
this plan cannot be built as a project."), and the planner's refusal reasons when there are any.
Action: `#projectCreate` "Create and build" (primary), disabled until a plan exists.

The topology is one inline SVG, built from the manifest with `document.createElementNS`, width
100 %, `viewBox` 0 0 640 H where H is 200 for two boards and 300 for three or four. Nodes are the
boards: rounded rectangles (`rx` 10, stroke `--border-strong`, fill `--bg`), the role in 14 px 600
weight, and a second line in 12 px `--muted`: the assigned board's name when one is assigned, else
"Demo N". Two boards sit left and right; three or four sit on a ring. Between every pair of boards a
thin line in `--border` with the transport name set once along the first line ("ESP-NOW"). Over it,
one arrow per direction that the contract uses: from every writer of a key to every reader, and from
every `from` to every `to` of an event; the arrow is a 1.5 px `--text` line with a small triangular
head, labelled in 12 px with the names it carries joined by ", " (a key and an event between the same
boards share one arrow). When both directions exist between a pair, the two arrows are offset 10 px
either side of the centre line. Below the SVG one `.hint` line: "Boards talk over <transport>. Arrows
show what travels and in which direction." The SVG has `role="img"`, an `aria-label` ("Topology:
left and right over ESP-NOW; demo.power and button.pressed travel from left to right") and a
`<title>` with the same text. (decision: the topology is drawn in the page's monochrome, not in the
state colours; it is a picture of the plan, not a status display.)

### Step 3, "Assign boards"

`#projectBoards`: one `.board-card` per board the registry knows for this demo (`devices()` from the
builder, filtered to `paired !== false` and matching demo), plus a card for any assigned id the
registry no longer lists (labelled "not in the list"). Two columns at desktop, one at 600 px. Each
card: a presence dot (`.dot.online/.offline`, as the device list uses) and the board's name in
600 weight; the id in `--mono` 12 px; one presence line: "Online over Wi-Fi at 10.0.0.5", "Online via
the cloud, seen 2 min ago", "Online (simulated by the backend)" when `device.simulated`, "Offline",
or "Not on Wi-Fi" appended for a Wi-Fi LAN project when the board reports no network; and the role
picker: a `<select>` labelled "Runs" with "No role" and every role of the project whose demo matches
the board's (a role without a demo matches every board). (decision) A project can plan boards of
both demos; this page lists only its own demo's boards, so a role of the other demo cannot be
assigned here: the hint then says 'Role "x" is a Demo 2 board: assign it from the Demo 2 dashboard.'
and that role counts as unassigned for the deploy gate on this page. Choosing a role
posts `/api/projects/<id>/assign {role, deviceId}`; if the board held another role, that role is
cleared first with `{role, deviceId: null}`; choosing "No role" clears the board's role. A role held
by another board moves to this one (the backend overwrites; the other card then shows "No role").
Cards re-render when the registry changes: the module polls `devices()` every `pollMs` while the
multi flow is visible and re-renders only when the cards' signature changed (so an open `<select>` is
not torn down). `#projectAssignHint` beneath: before a project exists, "Create the project first;
the boards are assigned while the applications build."; with no boards, "No paired boards yet. Connect
a board in Single board mode, then come back." with `#projectGoSingle` (text button "Connect a board")
switching the mode; with roles unassigned, 'Give a board to "left" and "right" before deploying.'; when
every role has a board, "Every role has a board."

### Step 4, "Build and deploy"

`#projectProgress` (one overall bar, as today). `#projectRoles`: one `.board-row` per role, a grid
of four cells at desktop and stacked at 600 px: the role and the assigned board (name, or "no board
yet"); Build (`.cell-build`: a chip Queued, Generating, Repairing, Compiling, Validating, Ready or
Failed, plus the role's own bar and a one-line stage); Deploy (`.cell-deploy`: a chip Waiting,
Deploying 45 %, Done, Failed, Skipped, Cancelled or Interrupted); Link (`.cell-link`: a chip Unknown,
Connected, Paired but not talking, Not paired, Unreachable, Stranger, Old version). Chips reuse the
`.phases span` styles (neutral, `.active`, `.done`, `.failed`). Actions: `#projectFlash` "Deploy to the
boards" (primary; enabled when every build is ready, the applications agree and every role has a
board) and `#projectRetry` "Retry" (after a failed, cancelled or interrupted deployment).
`#projectDeployStatus` (one line: "Deploying "right" onto Board B: transferring (45 %)."; "Deployed
and verified: version 1 runs on 2 boards."; "Interrupted by a backend restart; retry to resume from
the board that was being flashed."). `#projectApplication` (the application check: "Application
verified: demo.power travelled from left to right in 140 ms. Event button.pressed reached right from
left in 90 ms." or "Application check failed: ...", success or error tone). `#projectVerification`
(a `.note`: "The boards found each other on their own." or "The boards were paired through the
dashboard; they did not find each other on their own.", plus a connectivity error if any).
`#projectCheckedBy` (a `.hint`, shown with any result): when every board of the deployment is listed
by this page and none is `simulated`, "Checked by this backend on your boards. This is a software
check, not hardware validation."; when any is `simulated`, "Checked by this backend with simulated
boards. Nothing here ran on hardware."; when any board is unknown to this page (a board of the other
demo), "Checked by this backend. One or more boards are not listed on this page, so this is not
hardware evidence." (decision: the group record does not say which boards are simulated, so the page
judges from its own board list and never claims hardware when it cannot see the board.)
`#projectDiagnostics` (`details` "Details", open only when there is
something: per-board failures with attempts, connectivity and application errors, the link facts
each board reported: "left (ATECH-...): ble link, 1 connection, MTU 247", and the group's warnings).

## 6. Vocabulary

Plain words, used the same everywhere: "connection" (not transport) in copy, with the registry's
names ESP-NOW, Wi-Fi LAN, Bluetooth LE; "version" for a revision ("version 2 on the boards"); "deploy"
(not flash) for putting firmware on boards, so the badge says Deploying and the button says Deploy to
the boards; "application" for a board's generated program; "board" for a device; "plan" for the
planner's proposal. Status words: Idle, Planning, Plan ready, Refused, Building, Build failed, Built,
Deploying, Verifying, Verified, Failed, Cancelled, Interrupted. The hosted/LAN hints the single flow
has keep their functional detail; sentences shorten where they can without losing a step.

## 7. Developer SDK section

`#sdkPanel`, a `.card` after the active flow and before Advanced, heading "Developer SDK", one
line: "AtechSync is the C++ library the boards run: one engine, three connections, the same
application code on every one." Then three parts in one grid (three columns at desktop, one at 600 px):

- Links: `#sdkReadme` "Documentation" (the AtechSync README on GitHub), `#sdkApi` "API reference"
  (the README's SyncLink contract section, `#the-synclink-contract`), `#sdkHeaders` "Header files"
  (`shared/AtechSync/src` on GitHub). All `target="_blank" rel="noreferrer"`.
- Examples: `#sdkExampleEspNow` "ESP-NOW pair", `#sdkExampleWifi` "Wi-Fi LAN pair", `#sdkExampleBle`
  "Bluetooth LE pair" (the three `examples/` directories on GitHub), with the line "The same app.cpp
  runs in all three."
- Connections this backend offers: `#sdkTransports`, a list from `/api/transports`: "ESP-NOW, up to 4
  boards", "Wi-Fi LAN, up to 4 boards", "Bluetooth LE, up to 3 boards"; hidden when the route is
  unavailable. This is also how a reader sees that a given deployment supports Bluetooth LE.

Beneath the grid, "Verification" as two short columns (`.verification`):

- `#sdkSoftware`, "Checked by software": a static sentence: "Every application is compiled, the
  applications of one project are checked against each other, and every deployment is verified by
  asking the boards whether they talk; the backend's simulated boards exercise all of this without
  hardware."
- `#projectHardwareStatus`, "Validated on hardware": from `/api/hardware-acceptance`: "No physical
  two-board run has been recorded yet." when pending, else "Runs on two boards: stock: pass
  (2026-12-10); wifi-lan: fail (2026-12-11)." Hidden when the route is unavailable.

GitHub base: `https://github.com/rohanpk2/atech/blob/main/atech-ble-ota-demos/` (and `tree/main` for
directories), the same repository the header's SDK docs link already uses.

## 8. Behaviour kept from today

Planning posts `/api/projects/plan {prompt, dryRun: true[, transport]}`; creating posts the
previewed manifest back `{manifest, prompt}` and adopts the 202; the revision is polled every
`pollMs` until every build is final; deploying posts `/revisions/<rev>/deploy`, the group is polled
until final, then the project is refreshed; retry posts `/api/group-deployments/<id>/retry`; selecting
a listed project adopts it and fetches its latest group; one failed poll never stops a loop; the
module returns `{state, refresh, select, plan, create, flash, retry, setMode}`.

## 9. Copy pass on the single-board flow

Sentences shorten, nothing functional disappears. Step 1's "How to connect a new board" keeps its
numbered steps and both hints (the pins in section 3); the words around them lose repetition. The
Advanced card notes stay. The intro and the step headings stay as they are ("Connect your board",
"Describe what it should do", "Deploy to the board").

## 10. Tests

- `builder/test/dashboard-projects.test.js` (jsdom, both demos): default mode single with the three
  steps visible and the project flow hidden; the switch moves to multi (flow visible, single steps
  hidden, `body.dataset.mode`, stored and restored, hash wins); a 404 backend hides the switch and
  the flow and logs nothing; cards: Auto plus the registry's three in order, Auto selected, choosing
  ESP-NOW puts `transport` in the plan body and the hint names radio range, Bluetooth LE's hint names
  range and three boards; the topology SVG has two node labels and arrow labels `demo.power` and
  `button.pressed` after planning, and names the assigned board after assignment; two board cards
  with presence words and a role select each, choosing a role posts assign (and clears a previous
  role first), "not on Wi-Fi" for a Wi-Fi LAN project; per-board rows reach Build Ready, Deploy Done,
  Link Connected, with the application line and the notes; the simulated caveat appears when a board
  is simulated; a failed deployment shows the failure, the retry posts and the row recovers; the SDK
  section lists the three connections and the hardware status, pending and recorded.
- `web-shared/atech-builder.test.js`: `KNOWN_IDS` updated; the projects module's ids exist in both
  pages; the SDK links are present in both pages; the mode switch ids exist; no em dashes.
- The demo `dashboard.test.js` files: unchanged pins, plus the new wrapper ids where they list ids.
- `builder/test/dashboard-dom.test.js` and the other dashboard suites: pass unchanged (single mode
  is the default and the boot path is the same).

## 11. Software verification and hardware validation of this work

Software: the jsdom suites above, the structure tests, the builder suite (`npm test` in `builder/`),
the frontend suite (`npm test` in `vercel-frontend/`), and the production check: the backend half is
already true (`/api/transports` through `atech-demo.vercel.app` lists `esp-now`, `wifi-lan` and `ble`
on 2026-12-08); the frontend half (both pages served with the new markup, the cards rendering
Bluetooth LE) can only be checked after `main` is pushed, which deploys production. (decision) This
work ends at the finishing menu like the earlier milestones: merging and pushing is the owner's
choice there; if they choose to push, the frontend check runs as part of this work, otherwise it is
reported as pending with the exact commands. Hardware: none of this work runs on a board; the
hardware acceptance runs recorded by the backend remain the only hardware evidence, and the dashboard
says so.

## 12. Left to the builder

Exact spacing values inside the new blocks (within the page's 8 px rhythm); the ring layout
arithmetic for three and four nodes; the shape of the arrowhead; how the per-board row degrades on a
narrow screen (stacked cells with their labels); the order of the Advanced section relative to the
SDK card (SDK first); the wording of error lines that the backend supplies verbatim.
