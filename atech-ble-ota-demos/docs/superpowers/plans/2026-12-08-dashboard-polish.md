# Dashboard polish for the multi-board SDK delivery: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give both dashboards a Single board / Multi-board project mode switch, a first-class four-step multi-board flow (connection cards from the registry, a topology drawing, board cards, per-board build/deploy/link status), a Developer SDK section with the software-versus-hardware verification status, and plainer copy, without touching the backend or the C++ library.

**Architecture:** The two `index.html` pages gain the mode switch, the project flow markup and the SDK card (identical shared regions); `web-shared/builder.css` gains the new blocks on the existing tokens; `web-shared/atech-projects.js` is rewritten around the same backend calls and polling loops, owning the mode switch, the cards, the topology SVG, the board cards, the per-board rows and the SDK section; `web-shared/atech-builder.js` only passes `refreshDevices` to the mount. Tests are jsdom (`builder/test/dashboard-projects.test.js`), pure-function unit tests on the exported `topologyModel`, and the structure test (`web-shared/atech-builder.test.js`).

**Tech Stack:** vanilla HTML/CSS/JS served statically, `node:test` + jsdom in `builder/`.

**Spec:** `atech-ble-ota-demos/docs/superpowers/specs/2026-12-08-dashboard-polish-design.md`

All paths below are relative to `atech-ble-ota-demos/`. Commands run from `builder/` unless stated. Commit messages end with `Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>`.

## Global Constraints

- No change under `builder/lib`, `builder/server.js`, `shared/`, `vercel-frontend/` (spec section 1).
- Design tokens are the `:root` variables of `demo1-custom-gatt/web/styles.css`; no new colour value anywhere (spec 3).
- No em dash (U+2014) in HTML, CSS or JS; no middle dots; no all-caps labels (spec 3, demo tests).
- Every id the shared modules address through `$('id')` is in `KNOWN_IDS` of `web-shared/atech-builder.test.js` and present in both pages; `/shared/atech-projects.js` loads before `/shared/atech-builder.js`; `methodWifi` and `methodHotspot` remain the only deployment method cards; no `methodBle` (spec 3).
- The projects module calls the backend only through the builder's `api()`, polls, opens no dialog, shows no code; on a 404 from `/api/projects` every multi-board element is hidden and nothing is logged (spec 3).
- Hotspot copy pins stay: `ATECH-&lt;suffix&gt;`, `http://192.168.4.1`, "hold the physical <strong>BOOT</strong> button for about 3 seconds", "does not upload over the hotspot", "Join this network", `href="install.html"`, "Board connections", demo2 "gb88", `sdkDocsLink` in both headers (spec 3).
- Vocabulary (spec 6): connection, version, deploy (never flash), application, board, plan; badges Idle, Planning, Plan ready, Refused, Building, Build failed, Built, Deploying, Verifying, Verified, Failed, Cancelled, Interrupted.
- Accessibility floor (spec 3): `aria-pressed` on toggling cards and mode buttons, `role="progressbar"` with values on bars, SVG `role="img"` + `aria-label` + `<title>`, no colour-only meaning, layout works at 360 px.

## Review Focus

1. `localStorage` that throws (private mode) or holds garbage: the page must still boot in single mode with no error (test in Task 2).
2. A registry with four entries, and a registry answering an empty list or an error: four cards in order, or Auto plus ESP-NOW (test in Task 3).
3. A board that is assigned and then vanishes from the registry: its card stays as "not in the list", keeps its role, and the deploy gate still counts it (test in Task 5).
4. Switching mode during a running group deployment and back: polling never stops, the devices poll stops in single mode and resumes in multi, the state is intact (test in Task 6).
5. A contract with several writers or readers on one key, and a three-board plan: arrows dedupe per directed pair with joined labels, three nodes and three links (test in Task 4).

---

### Task 1: Page structure and styles

**Files:**
- Modify: `demo1-custom-gatt/web/index.html`, `demo2-bleota-library/web/index.html` (intro, mode switch, `#singleFlow`, the project flow, the SDK card; script/style version bumps `builder.css?v=6`, `atech-projects.js?v=2`, `atech-builder.js?v=7`)
- Modify: `web-shared/builder.css` (new blocks appended after the existing project block)
- Modify: `web-shared/atech-builder.test.js` (`KNOWN_IDS`, new structure rules)
- Test: `web-shared/atech-builder.test.js`, `demo1-custom-gatt/web/dashboard.test.js`, `demo2-bleota-library/web/dashboard.test.js`

**Interfaces:**
- Produces the ids every later task addresses (spec 4, 5, 7): `introLine`, `modeSwitch`, `modeSingle`, `modeMulti`, `singleFlow`, `projectsPanel`, `projectTitle`, `projectBadge`, `projectList`, `projectStepDescribe`, `projectStepPlan`, `projectStepAssign`, `projectStepDeploy`, `projectPrompt`, `projectTransports`, `projectTransportHint`, `projectPlan`, `projectStatus`, `projectPreview`, `projectPreviewName`, `projectTopology`, `projectTopologyNote`, `projectPreviewBoards`, `projectPreviewContract`, `projectCreate`, `projectBoards`, `projectAssignHint`, `projectGoSingle`, `projectProgress`, `projectProgressBar`, `projectRoles`, `projectFlash`, `projectRetry`, `projectDeployStatus`, `projectApplication`, `projectVerification`, `projectCheckedBy`, `projectDiagnostics`, `projectDiagLog`, `projectLinkDiag`, `sdkPanel`, `sdkReadme`, `sdkApi`, `sdkHeaders`, `sdkExampleEspNow`, `sdkExampleWifi`, `sdkExampleBle`, `sdkTransports`, `sdkSoftware`, `projectHardwareStatus`.
- Keeps, for the unchanged module until Tasks 3 and 6 replace them: `projectTransport` (the `<select>`, inside step 1), `projectDeployPhases` and `projectConnectivity` (inside step 4). They leave in those tasks.
- Produces CSS classes: `.modes` (segmented control; `button[aria-pressed="true"]` filled `--ink`, white text), `.methods.four`, `.project-flow`, `.project-head`, `.topology` (svg `width:100%; height:auto; display:block`), `.topology-note`, `.board-cards` (2 columns, 1 at 600 px), `.board-card`, `.board-card .presence`, `.board-rows`, `.board-row` (grid `minmax(0,1.2fr) repeat(3, minmax(0,1fr))`, stacked at 600 px with `.cell::before { content: attr(data-label) }`), `.cell`, `.sdk-grid` (3 columns, 1 at 600 px), `.sdk-grid h3`, `.verification` (2 columns, 1 at 600 px). The `.phases span` chip styles are reused for `.cell .chip-state` by listing `.cell-state` beside `.phases span` in the four existing rules.

- [ ] **Step 1: Extend the structure test**

In `web-shared/atech-builder.test.js`: add every id in Produces to `KNOWN_IDS` (keep the three kept ids). After the existing per-demo loop add:

```js
const SHARED_IDS = ['introLine', 'modeSwitch', 'modeSingle', 'modeMulti', 'singleFlow', 'projectsPanel', 'projectTitle', 'projectStepDescribe',
  'projectStepPlan', 'projectStepAssign', 'projectStepDeploy', 'projectTransports', 'projectTopology', 'projectBoards', 'projectGoSingle',
  'projectCheckedBy', 'sdkPanel', 'sdkReadme', 'sdkApi', 'sdkHeaders', 'sdkExampleEspNow', 'sdkExampleWifi', 'sdkExampleBle', 'sdkTransports', 'sdkSoftware'];
for (const demo of ['demo1-custom-gatt', 'demo2-bleota-library']) {
  const html = fs.readFileSync(path.join(__dirname, '..', demo, 'web', 'index.html'), 'utf8');
  for (const id of SHARED_IDS) assert.ok(html.includes(`id="${id}"`), `${demo} must contain #${id}`);
  assert.match(html, /<ol id="singleFlow" class="steps-flow">/, 'the single-board steps are one switchable block');
  assert.match(html, /id="projectStepDescribe"[\s\S]*id="projectStepPlan"[\s\S]*id="projectStepAssign"[\s\S]*id="projectStepDeploy"/, 'four steps in order');
  assert.ok(html.indexOf('id="projectsPanel"') < html.indexOf('id="sdkPanel"') && html.indexOf('id="sdkPanel"') < html.indexOf('id="bleConsole"'), 'SDK card sits between the flows and Advanced');
  assert.match(html, /id="sdkReadme"[^>]*href="https:\/\/github\.com\/rohanpk2\/atech\/blob\/main\/atech-ble-ota-demos\/shared\/AtechSync\/README\.md"/);
  assert.match(html, /id="sdkApi"[^>]*href="[^"]*README\.md#the-synclink-contract"/);
  assert.match(html, /id="sdkHeaders"[^>]*href="https:\/\/github\.com\/rohanpk2\/atech\/tree\/main\/atech-ble-ota-demos\/shared\/AtechSync\/src"/);
  for (const [id, dir] of [['sdkExampleEspNow', 'EspNowPair'], ['sdkExampleWifi', 'WifiLanPair'], ['sdkExampleBle', 'BlePair']]) {
    assert.match(html, new RegExp(`id="${id}"[^>]*href="https://github\\.com/rohanpk2/atech/tree/main/atech-ble-ota-demos/shared/AtechSync/examples/${dir}"`));
  }
  assert.doesNotMatch(html, /id="methodBle"/);
  assert.match(html, /id="modeSingle"[^>]*aria-pressed="true"/, 'single board is the mode at load');
  assert.match(html, /id="modeMulti"[^>]*disabled/, 'multi-board waits for the backend');
}
const css = fs.readFileSync(path.join(__dirname, 'builder.css'), 'utf8');
for (const cls of ['.modes', '.methods.four', '.project-flow', '.project-head', '.topology', '.board-cards', '.board-card', '.board-rows', '.board-row', '.sdk-grid', '.verification']) {
  assert.ok(css.includes(cls), `builder.css must style ${cls}`);
}
assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b(?![^{]*})/i, 'no new colour literals: tokens only');
assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'builder.css'), 'utf8') + html, /—|·/, 'no em dashes or middle dots');
```

(`html` in the last line is the demo2 page from the loop's final iteration; keep the variable in scope or read it again.) Note the colour literal check must tolerate the one existing `#fff` on `.step-marker`: write it as `assert.equal((css.match(/#[0-9a-f]{3,8}\b/gi) || []).filter(c => c.toLowerCase() !== '#fff').length, 0)`.

- [ ] **Step 2: Run it to see it fail**

Run: `node web-shared/atech-builder.test.js` (from `atech-ble-ota-demos/`)
Expected: AssertionError on `demo1-custom-gatt must contain #introLine`.

- [ ] **Step 3: Write the markup in both pages**

In both `index.html` files, identically:

- Intro: `<h1>Build firmware for your boards</h1><p id="introLine">Connect a board, describe what it should do, and deploy.</p>`, then
  `<div id="modeSwitch" class="modes" role="group" aria-label="Mode"><button id="modeSingle" type="button" aria-pressed="true">Single board</button><button id="modeMulti" type="button" aria-pressed="false" disabled>Multi-board project</button></div>`.
- Wrap the existing steps: `<ol id="singleFlow" class="steps-flow">`.
- Replace the `#projectsPanel` card with `<section id="projectsPanel" class="project-flow" aria-label="Multi-board project" hidden>` containing `<div class="project-head"><h2 id="projectTitle">New project</h2><span id="projectBadge" class="badge neutral">Idle</span></div><div id="projectList" class="project-list"></div>` and an `<ol class="steps-flow">` with four `li.step` (`projectStepDescribe` `data-state="active"`, the others `todo`), each a `.step-marker` and a `section.card`:
  - Describe the project: `#projectPrompt` (placeholder "Two boards. Pressing the button on the first toggles the LED on the second."), `<div id="projectTransports" class="methods four" role="group" aria-label="Boards talk over"></div>`, the kept `<label class="project-transport" hidden><select id="projectTransport"><option value="">Let the planner choose</option><option value="esp-now">ESP-NOW</option></select></label>`, `#projectTransportHint`, actions with `#projectPlan` "Plan the project" (secondary), `#projectStatus`.
  - Review the plan: `#projectPreview hidden` with `#projectPreviewName` (h3), `<div id="projectTopology" class="topology" hidden></div>`, `<p id="projectTopologyNote" class="hint topology-note" hidden></p>`, `#projectPreviewBoards`, `#projectPreviewContract`; actions with `#projectCreate` "Create and build" (primary, disabled).
  - Assign boards: `<div id="projectBoards" class="board-cards"></div>`, `<p id="projectAssignHint" class="hint"></p>` containing nothing, then `<button id="projectGoSingle" class="btn text" type="button" hidden>Connect a board</button>`.
  - Build and deploy: `#projectProgress` (as today), `<div id="projectRoles" class="board-rows"></div>`, actions with `#projectFlash` "Deploy to the boards" (primary, hidden) and `#projectRetry` (hidden), `#projectDeployStatus`, the kept `#projectDeployPhases` and `#projectConnectivity` (both `hidden`), `#projectApplication`, `#projectVerification`, `<p id="projectCheckedBy" class="hint" hidden></p>`, `#projectDiagnostics` (summary "Details") with `#projectDiagLog` and `#projectLinkDiag`.
- After the flow, before `#bleConsole`: `<section id="sdkPanel" class="card sdk" aria-labelledby="sdk-heading">` with `<div class="card-head"><h2 id="sdk-heading">Developer SDK</h2></div><p class="note">AtechSync is the C++ library the boards run: one engine, three connections, the same application code on every one.</p><div class="sdk-grid">` three `<div>`s each with an `<h3>` ("Read", "Examples", "Connections this backend offers") and a `<ul>`: the links of spec 7 with their ids and hrefs (`target="_blank" rel="noreferrer"`), the examples list followed by `<p class="hint">The same app.cpp runs in all three.</p>`, and `<ul id="sdkTransports" hidden></ul>`; then `<div class="verification"><div><h3>Checked by software</h3><p id="sdkSoftware" class="hint">Every application is compiled, the applications of one project are checked against each other, and every deployment is verified by asking the boards whether they talk. The backend's simulated boards exercise all of this without hardware.</p></div><div><h3>Validated on hardware</h3><p id="projectHardwareStatus" class="hint" hidden></p></div></div>`.
- Bump `builder.css?v=6`, `atech-projects.js?v=2`, `atech-builder.js?v=7`.

- [ ] **Step 4: Write the styles**

Append to `web-shared/builder.css` the blocks named in Produces, on tokens only. Key values: `.modes { display:inline-flex; padding:3px; border:1px solid var(--border-strong); border-radius:999px; margin-bottom:24px }`, `.modes button { height:32px; padding:0 16px; border:0; border-radius:999px; background:none; color:var(--muted); font-size:13px; font-weight:500; cursor:pointer }`, `.modes button[aria-pressed="true"] { background:var(--ink); color:#fff }` (the one literal shared with `.step-marker`), `.modes button:disabled { opacity:.4; cursor:not-allowed }`; `.methods.four { grid-template-columns: repeat(4, minmax(0,1fr)); margin-top:12px }` and in the 900 px query `.methods.four { grid-template-columns: repeat(2, minmax(0,1fr)) }`, 600 px `1fr`; `.project-head { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:16px }`; `.board-card` like `.project-role` (border, `--radius-sm`, `--surface`) with `.board-card .presence { color: var(--muted); font-size:12px }` and `.board-card select { max-width:100% }`; `.board-row` grid as in Produces with `.cell { display:grid; gap:6px; min-width:0 }` and `.cell-state` added to the four `.phases span` rules; `.sdk { margin-top:20px }`, `.sdk-grid { display:grid; grid-template-columns: repeat(3, minmax(0,1fr)); gap:16px }`, `.sdk-grid h3, .verification h3 { margin:0 0 6px; font-size:13px; font-weight:600 }`, `.sdk-grid ul { margin:0; padding:0; list-style:none; display:grid; gap:4px; font-size:13px }`, `.verification { display:grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap:16px; margin-top:16px; padding-top:14px; border-top:1px solid var(--border) }`. Remove the now-unused `.project-transport` rules only in Task 3.

- [ ] **Step 5: Run the structure and page tests**

Run: `node web-shared/atech-builder.test.js && node demo1-custom-gatt/web/dashboard.test.js && node demo2-bleota-library/web/dashboard.test.js` (from `atech-ble-ota-demos/`)
Expected: all three exit 0 with their final console lines.

- [ ] **Step 6: Run the jsdom suites unchanged**

Run: `npm test -- test/dashboard-projects.test.js test/dashboard-dom.test.js` (from `builder/`)
Expected: pass (the existing module still finds every id it uses).

- [ ] **Step 7: Commit**

```bash
git add demo1-custom-gatt/web/index.html demo2-bleota-library/web/index.html web-shared/builder.css web-shared/atech-builder.test.js
git commit -m "feat(dashboard): mode switch, four-step project flow and Developer SDK markup on both pages"
```

---

### Task 2: Mode switch

**Files:**
- Modify: `web-shared/atech-projects.js` (new section "modes"; `start()`), `web-shared/atech-builder.js:2082` (pass `refreshDevices`)
- Test: `builder/test/dashboard-projects.test.js`

**Interfaces:**
- Consumes Task 1 ids.
- Produces in the module: `setMode(mode)` (`'single'|'multi'`; sets `aria-pressed` on both buttons, `#singleFlow.hidden`, `#projectsPanel.hidden`, `doc.body.dataset.mode`, `#introLine.textContent` per spec 4, stores `atechMode<demo>` in `win.localStorage` inside try/catch, calls `onModeChanged()` which later tasks use to start/stop the devices poll); `initialMode()` (hash `#multi-board`/`#single-board` wins, else the stored value if it is one of the two, else `'single'`); `mount` option `refreshDevices` (optional function); the returned object gains `setMode`. `start()`: on 404 hides `#modeSwitch` and the panel and returns; otherwise enables `#modeMulti` and applies `initialMode()`; the SDK transports list and hardware status load only when the backend has project routes (as today for the panel).

- [ ] **Step 1: Write the failing tests**

Add to `builder/test/dashboard-projects.test.js` (the `bootDashboard` helper accepts a new `hash` option that is appended to the jsdom url, and a `storage` option that seeds `window.localStorage` before scripts run):

```js
test('modes: the page boots single, the switch opens the multi-board flow, the choice is stored and the hash wins', async () => {
  const {doc, window, errors} = await bootDashboard(1, {routes: {'/api/transports': TRANSPORTS, '/api/hardware-acceptance': HARDWARE_PENDING, '/api/projects': []}});
  assert.equal(doc.body.dataset.mode, 'single');
  assert.equal(doc.getElementById('singleFlow').hidden, false);
  assert.equal(doc.getElementById('projectsPanel').hidden, true);
  assert.equal(doc.getElementById('modeMulti').disabled, false, 'the backend has project routes');
  doc.getElementById('modeMulti').click();
  assert.equal(doc.body.dataset.mode, 'multi');
  assert.equal(doc.getElementById('singleFlow').hidden, true);
  assert.equal(doc.getElementById('projectsPanel').hidden, false);
  assert.equal(doc.getElementById('modeMulti').getAttribute('aria-pressed'), 'true');
  assert.equal(doc.getElementById('modeSingle').getAttribute('aria-pressed'), 'false');
  assert.match(doc.getElementById('introLine').textContent, /two or more boards/);
  assert.equal(window.localStorage.getItem('atechMode1'), 'multi');
  doc.getElementById('modeSingle').click();
  assert.equal(doc.body.dataset.mode, 'single');
  assert.match(doc.getElementById('introLine').textContent, /Connect a board/);
  const again = await bootDashboard(1, {routes: {...}, storage: {atechMode1: 'multi'}});
  assert.equal(again.doc.body.dataset.mode, 'multi', 'the stored mode is restored');
  const hashed = await bootDashboard(1, {routes: {...}, storage: {atechMode1: 'multi'}, hash: '#single-board'});
  assert.equal(hashed.doc.body.dataset.mode, 'single', 'the hash wins');
  assert.deepEqual(errors, []);
});

test('modes: a backend without project routes hides the switch and keeps the single-board page', async () => {
  const calls = [];
  const {doc, errors} = await bootDashboard(2, {routes: {}, calls, storage: {atechMode2: 'multi'}});
  assert.equal(doc.getElementById('modeSwitch').hidden, true);
  assert.equal(doc.getElementById('projectsPanel').hidden, true);
  assert.equal(doc.getElementById('singleFlow').hidden, false);
  assert.equal(doc.body.dataset.mode, 'single');
  assert.doesNotMatch(doc.getElementById('log').textContent, /project/i);
  assert.deepEqual(errors, []);
});

test('modes: a localStorage that throws leaves the page in single mode without an error', async () => {
  const {doc, errors} = await bootDashboard(1, {routes: {'/api/projects': [], '/api/transports': TRANSPORTS, '/api/hardware-acceptance': HARDWARE_PENDING}, brokenStorage: true});
  assert.equal(doc.body.dataset.mode, 'single');
  doc.getElementById('modeMulti').click();
  assert.equal(doc.body.dataset.mode, 'multi');
  assert.deepEqual(errors, []);
});
```

`brokenStorage` makes `bootDashboard` define `window.localStorage` as a getter that throws (`Object.defineProperty(window, 'localStorage', {get() { throw new Error('denied'); }, configurable: true})`). Replace the existing test "a backend without project routes keeps the panel hidden and says nothing" with the second test above.

- [ ] **Step 2: Run them to see them fail**

Run: `npm test -- test/dashboard-projects.test.js`
Expected: the three new tests fail (`dataset.mode` undefined; `modeMulti.disabled` true).

- [ ] **Step 3: Implement the modes section and the mount option**

In `atech-projects.js` add the "modes" section with `initialMode()`, `setMode(mode)`, the two click handlers, `#projectGoSingle` → `setMode('single')`, and `start()` as in Interfaces; `mount` destructures `refreshDevices = null`. In `atech-builder.js` line 2082 add `refreshDevices` to the mount call (it is a hoisted function declaration in the same scope).

- [ ] **Step 4: Run the suite**

Run: `npm test -- test/dashboard-projects.test.js test/dashboard-dom.test.js`
Expected: pass.

- [ ] **Step 5: Commit**

```bash
git add web-shared/atech-projects.js web-shared/atech-builder.js builder/test/dashboard-projects.test.js
git commit -m "feat(dashboard): Single board and Multi-board project modes, stored per browser, hash override, hidden on an old backend"
```

---

### Task 3: Connection cards

**Files:**
- Modify: `web-shared/atech-projects.js` (replace `loadTransports`/`renderTransportHint`), both `index.html` (remove the kept `<select>` label), `web-shared/builder.css` (drop `.project-transport`), `web-shared/atech-builder.test.js` (drop `projectTransport` from `KNOWN_IDS`)
- Test: `builder/test/dashboard-projects.test.js`

**Interfaces:**
- Produces `TRANSPORT_BLURBS` (exported): `{'esp-now': 'Boards talk directly over the radio. No router.', 'wifi-lan': 'Boards talk over the Wi-Fi network they share.', ble: 'Boards talk over Bluetooth, one connecting to the other.'}`; `renderTransportCards()` builds `#projectTransports` children: `button.method[data-transport][aria-pressed]` with `strong` (name) and `small` (blurb or registry summary, then "Up to N boards." and "Needs Wi-Fi." when `requiresWifi`), `.selected` on the chosen one; `chooseTransport(id)` sets `state.transport` and the hint per spec 5; `state.transports` as today; the fallback list when the route fails is `[{id: 'esp-now', name: 'ESP-NOW', maxBoards: 4, requiresWifi: false, requirements: [], whenToUse: ''}]`.

- [ ] **Step 1: Write the failing tests**

Replace every `#projectTransport` use in the suite with the cards:

```js
const cards = () => [...doc.querySelectorAll('#projectTransports .method')];
assert.deepEqual(cards().map(c => c.dataset.transport), ['', 'esp-now', 'wifi-lan', 'ble'], 'Auto, then the registry in order');
assert.deepEqual(cards().map(c => c.querySelector('strong').textContent), ['Auto', 'ESP-NOW', 'Wi-Fi LAN', 'Bluetooth LE']);
assert.equal(cards()[0].getAttribute('aria-pressed'), 'true');
assert.match(cards()[3].textContent, /Up to 3 boards/);
assert.match(cards()[2].textContent, /Needs Wi-Fi/);
assert.doesNotMatch(cards()[2].textContent, /UDP/, 'cards speak plainly');
assert.match(doc.getElementById('projectTransportHint').textContent, /planner picks/i);
cards()[1].click();
assert.equal(cards()[1].getAttribute('aria-pressed'), 'true');
assert.equal(cards()[0].getAttribute('aria-pressed'), 'false');
assert.match(doc.getElementById('projectTransportHint').textContent, /ESP-NOW needs boards within radio range/);
cards()[3].click();
assert.match(doc.getElementById('projectTransportHint').textContent, /Bluetooth range[\s\S]*three boards/);
cards()[0].click();
```

In the main flow test keep `planCalls[0].body.transport === undefined` after choosing Auto; in the Bluetooth and Wi-Fi tests click the card instead of setting the select. Add:

```js
test('connection cards follow the registry: four entries give four cards, an empty or failed registry gives Auto and ESP-NOW', async () => {
  const four = [...TRANSPORTS, {id: 'thread', name: 'Thread', requiresWifi: false, maxBoards: 8, pairing: 'discovery', summary: 'Boards talk over a Thread mesh.', requirements: ['a Thread radio'], whenToUse: 'Rarely.'}];
  const a = await bootDashboard(1, {routes: {'/api/projects': [], '/api/transports': four, '/api/hardware-acceptance': HARDWARE_PENDING}});
  assert.deepEqual([...a.doc.querySelectorAll('#projectTransports .method')].map(c => c.dataset.transport), ['', 'esp-now', 'wifi-lan', 'ble', 'thread']);
  assert.match([...a.doc.querySelectorAll('#projectTransports .method')][4].textContent, /Thread mesh[\s\S]*Up to 8 boards/, 'an unknown id shows the registry summary');
  const b = await bootDashboard(1, {routes: {'/api/projects': [], '/api/transports': {status: 500, body: {error: 'x'}}, '/api/hardware-acceptance': HARDWARE_PENDING}});
  assert.deepEqual([...b.doc.querySelectorAll('#projectTransports .method')].map(c => c.dataset.transport), ['', 'esp-now']);
  assert.deepEqual(a.errors.concat(b.errors), []);
});
```

- [ ] **Step 2: Run to see them fail**

Run: `npm test -- test/dashboard-projects.test.js`
Expected: `#projectTransports .method` empty, so the deepEqual on `['', 'esp-now', 'wifi-lan', 'ble']` fails.

- [ ] **Step 3: Implement the cards**

Replace the select code with `renderTransportCards()` and `chooseTransport(id)` per Interfaces; `loadTransports()` keeps its fetch and then calls `renderTransportCards()` and `chooseTransport('')`. Remove the `<label class="project-transport">` from both pages, the `.project-transport` CSS rules, the `projectTransport` id from `KNOWN_IDS`, and the `$('projectTransport')` listener.

- [ ] **Step 4: Run the suites**

Run: `npm test -- test/dashboard-projects.test.js && (cd .. && node web-shared/atech-builder.test.js)`
Expected: pass.

- [ ] **Step 5: Commit**

```bash
git add web-shared/atech-projects.js demo1-custom-gatt/web/index.html demo2-bleota-library/web/index.html web-shared/builder.css web-shared/atech-builder.test.js builder/test/dashboard-projects.test.js
git commit -m "feat(dashboard): connection cards from the transport registry, Auto first, plain blurbs, registry requirements in the hint"
```

---

### Task 4: Plan review, topology and step markers

**Files:**
- Modify: `web-shared/atech-projects.js` (`topologyModel`, `renderTopology`, `renderSteps`, `renderPreview`, project title)
- Create: `builder/test/topology.test.js`
- Test: `builder/test/dashboard-projects.test.js`

**Interfaces:**
- Produces `topologyModel(manifest, assignments = {}, names = {})` (exported, pure): returns `{nodes: [{role, demo, label, sub, x, y}], links: [{from, to, x1, y1, x2, y2}], arrows: [{from, to, labels: [string], x1, y1, x2, y2}], transport, width: 640, height: 200|300, description: string}`. Nodes: two boards at x 120 and 520, y H/2; three or four on a ring of radius 100 around (320, H/2) starting at the top. `sub` is `names[assignments[role]]` (or the id) when assigned, else `Demo <demo>`. Links: every unordered pair once. Arrows: one per directed pair `(from, to)` that appears as a key writer→reader or event from→to, labels in first-seen order, deduplicated; when both directions exist both arrows are offset 10 px perpendicular. `description`: "Topology: left and right over ESP-NOW; demo.power and button.pressed travel from left to right" (roles joined with "and", one clause per arrow joined with "; ").
- `renderTopology(model)` fills `#projectTopology` with one `svg[role=img][aria-label][viewBox]` containing a `<title>`, `line.link`, `text.transport`, `line.arrow` with `marker-end="url(#arrowhead)"`, `text.arrow-label`, `rect.node` + `text.node-label` + `text.node-sub`; `#projectTopologyNote` reads "Boards talk over <transport>. Arrows show what travels and in which direction."
- `renderSteps()` sets `data-state` on the four `li.step` per spec 5 and is called at the end of every render function. `#projectTitle` reads the manifest's or project's name, else "New project".

- [ ] **Step 1: Write the failing unit tests**

`builder/test/topology.test.js`:

```js
const {topologyModel} = require('../../web-shared/atech-projects.js');
test('two boards sit left and right with one link and one labelled arrow per direction used', () => {
  const m = topologyModel(manifest());   // the suite's fixture: demo.power left→right, button.pressed left→right
  assert.deepEqual(m.nodes.map(n => [n.role, n.x, n.y, n.sub]), [['left', 120, 100, 'Demo 1'], ['right', 520, 100, 'Demo 1']]);
  assert.equal(m.links.length, 1);
  assert.deepEqual(m.arrows.map(a => [a.from, a.to, a.labels]), [['left', 'right', ['demo.power', 'button.pressed']]]);
  assert.equal(m.description, 'Topology: left and right over ESP-NOW; demo.power and button.pressed travel from left to right');
});
test('both directions are drawn apart; several writers and readers make one arrow per pair', () => {
  const two = manifest(); two.contract.keys.push({key: 'ack', type: 'bool', writers: ['right', 'left'], readers: ['left', 'right']});
  const m = topologyModel(two);
  assert.deepEqual(m.arrows.map(a => [a.from, a.to, a.labels]), [['left', 'right', ['demo.power', 'button.pressed', 'ack']], ['right', 'left', ['ack']]]);
  assert.notEqual(m.arrows[0].y1, m.arrows[1].y1, 'opposite arrows are offset');
});
test('three boards form a ring with three links and the assigned board names as subtitles', () => {
  const three = manifest(); three.boards.push({role: 'hub', demo: 1, description: 'x', hardware: []});
  const m = topologyModel(three, {left: 'ATECH-1', hub: 'ATECH-2'}, {'ATECH-1': 'Board A'});
  assert.equal(m.nodes.length, 3); assert.equal(m.links.length, 3); assert.equal(m.height, 300);
  assert.deepEqual(m.nodes.map(n => n.sub), ['Board A', 'Demo 1', 'ATECH-2']);
});
```

(Define a local `manifest()` fixture identical to the jsdom suite's.) And in the jsdom flow test after planning:

```js
const svg = doc.querementById('projectTopology').querySelector('svg');
assert.ok(svg && svg.getAttribute('role') === 'img');
assert.match(svg.getAttribute('aria-label'), /left and right over ESP-NOW/);
assert.deepEqual([...svg.querySelectorAll('text.node-label')].map(t => t.textContent), ['left', 'right']);
assert.match([...svg.querySelectorAll('text.arrow-label')].map(t => t.textContent).join(' '), /demo\.power[\s\S]*button\.pressed/);
assert.match(doc.getElementById('projectTopologyNote').textContent, /Boards talk over ESP-NOW/);
assert.equal(doc.getElementById('projectTitle').textContent, 'Doorbell');
assert.equal(doc.getElementById('projectStepDescribe').dataset.state, 'done');
assert.equal(doc.getElementById('projectStepPlan').dataset.state, 'active');
```

and after assignment `assert.match([...svg.querySelectorAll('text.node-sub')].map(t => t.textContent).join(' '), /Board A/)`; after creation `projectStepPlan` is `done` and `projectStepAssign` `active`.

- [ ] **Step 2: Run to see them fail**

Run: `npm test -- test/topology.test.js test/dashboard-projects.test.js`
Expected: `topologyModel is not a function`; the jsdom assertions on the svg fail.

- [ ] **Step 3: Implement**

`topologyModel`, `renderTopology`, `renderSteps`, the title, and calls to `renderTopology(topologyModel(state.manifest, assignments, namesFromDevices()))` from `renderPreview` and after every assignment change. Export `topologyModel` and `TRANSPORT_BLURBS` beside `mount`.

- [ ] **Step 4: Run the suites**

Run: `npm test -- test/topology.test.js test/dashboard-projects.test.js`
Expected: pass.

- [ ] **Step 5: Commit**

```bash
git add web-shared/atech-projects.js builder/test/topology.test.js builder/test/dashboard-projects.test.js
git commit -m "feat(dashboard): the plan drawn as a topology, the project title and the four step markers"
```

---

### Task 5: Board assignment cards

**Files:**
- Modify: `web-shared/atech-projects.js` (replace `deviceOptions`/`fillSelect` and the per-role select with `renderBoards`, `assignBoard`, the devices poll)
- Test: `builder/test/dashboard-projects.test.js`

**Interfaces:**
- Produces `boardsForDemo()` (paired boards of this demo from `devices()`, plus `{id, missing: true}` for assigned ids not listed), `presenceLine(device, wifiProject)` (spec 5 strings; `formatAgo` from `root.AtechBuilder` when present), `renderBoards()` (cards with `.dot`, `strong` name, `.mono` id, `.presence`, `select` labelled "Runs" with "No role" and the roles whose demo matches), `assignBoard(deviceId, role)` (clears the board's previous role first, then assigns; "No role" clears), `startBoardsPolling()`/`stopBoardsPolling()` driven by `onModeChanged()` and `pollMs`, re-rendering only when the signature `JSON.stringify(boards.map(b => [b.id, b.name, b.online, b.simulated, b.via, wifi.connected, wifi.ip, cloud.lastSeenAt, assignments]))` changed; `renderAssignHint()` per spec 5 including the other-demo message.

- [ ] **Step 1: Write the failing tests**

In the flow test replace the select-based assignment:

```js
const boardCards = () => [...doc.querySelectorAll('#projectBoards .board-card')];
assert.equal(boardCards().length, 2);
assert.match(boardCards()[0].textContent, /Board A[\s\S]*ATECH-A1B2C3D4E5F6[\s\S]*Online over Wi-Fi at 10\.0\.0\.5/);
assert.ok(boardCards()[0].querySelector('.dot.online'));
const runs = boardCards()[0].querySelector('select');
assert.deepEqual([...runs.options].map(o => o.textContent), ['No role', 'left', 'right']);
runs.value = 'left'; runs.dispatchEvent(new window.Event('change'));
await wait(60);
assert.deepEqual(calls.find(c => c.url === '/api/projects/p1/assign').body, {role: 'left', deviceId: A});
```

Add tests:

```js
test('boards: moving a board to another role clears its old role first; an assigned board missing from the registry keeps its card', ...)
  // devices() lists only A; project assignments {left: A, right: B}; pick "right" on A's card →
  // calls: {role:'left', deviceId:null} then {role:'right', deviceId:A}; a card for B reads "not in the list" and its select shows "right".
test('boards: an offline board, a simulated board and the Wi-Fi caveat read in words', ...)
  // DEVICES with B offline and simulated → B's card: ".dot.offline", /Offline/; a simulated online board: /Online \(simulated by the backend\)/;
  // a wifi-lan project with B not on Wi-Fi: /not on Wi-Fi/.
test('boards: a role of the other demo cannot be given from this page and the hint says so', ...)
  // manifest with right.demo = 2 on the Demo 1 page → A's select options ['No role', 'left']; hint matches /"right" is a Demo 2 board: assign it from the Demo 2 dashboard/.
test('boards: with no paired boards the hint offers the single-board mode', ...)
  // devices [] → hint /No paired boards yet/; #projectGoSingle visible; click → body.dataset.mode 'single'.
test('boards: the cards follow the registry while the multi-board flow is open', ...)
  // routes '/api/devices' sequence: A online → A offline; wait 3 × pollMs in multi mode → ".dot.offline"; switch to single, flip back online, wait → still offline (poll stopped); switch to multi, wait → ".dot.online".
```

- [ ] **Step 2: Run to see them fail**

Run: `npm test -- test/dashboard-projects.test.js`
Expected: `#projectBoards .board-card` count 0.

- [ ] **Step 3: Implement**

Per Interfaces. `renderRoles()` no longer builds a select. `adopt()` and `assign` responses call `renderBoards()` and `renderTopology`. `onModeChanged()` starts the poll in multi and stops it in single.

- [ ] **Step 4: Run the suites**

Run: `npm test -- test/dashboard-projects.test.js test/dashboard-dom.test.js`
Expected: pass.

- [ ] **Step 5: Commit**

```bash
git add web-shared/atech-projects.js builder/test/dashboard-projects.test.js
git commit -m "feat(dashboard): board cards with presence, identity and a role picker; roles filtered by demo; the registry polled while the flow is open"
```

---

### Task 6: Per-board build, deploy and link status

**Files:**
- Modify: `web-shared/atech-projects.js` (`renderRoles` → rows, `renderGroup` → cells + status + checkedBy, vocabulary), both `index.html` (remove `#projectDeployPhases`, `#projectConnectivity`), `web-shared/atech-builder.test.js` (drop the two ids)
- Test: `builder/test/dashboard-projects.test.js`

**Interfaces:**
- Produces per role one `.board-row[data-role]` with cells: `.cell-role` (role `strong`, board name or "no board yet"), `.cell-build` (`span.cell-state` chip with `BUILD_BADGES`, the bar, the stage line), `.cell-deploy` (`span.cell-state`: "Not deployed" before a group, then `DEPLOY_LABELS = {queued: 'Waiting', deploying: 'Deploying <n>%', succeeded: 'Done', failed: 'Failed', skipped: 'Skipped', cancelled: 'Cancelled', interrupted: 'Interrupted'}` with classes `STEP_CLASSES`), `.cell-link` (`span.cell-state`: "Not checked" before verification, then `LINK_LABELS`: Connected (`done`), "Paired but not talking" (`active`), "Not paired", Unreachable, Stranger, "Old version" (`failed`), Unknown). `GROUP_BADGES` becomes `{queued: 'Deploying', deploying: 'Deploying', verifying: 'Verifying', succeeded: 'Verified', failed: 'Failed', cancelled: 'Cancelled', interrupted: 'Interrupted'}`. `#projectDeployStatus` texts per spec 5 with board names from `devices()`. `#projectCheckedBy` per spec 5 (three cases). `#projectDiagnostics` summary "Details"; link facts as today.

- [ ] **Step 1: Write the failing tests**

Replace the chip assertions in the flow test:

```js
const rows = () => [...doc.querySelectorAll('#projectRoles .board-row')];
assert.deepEqual(rows().map(r => r.querySelector('.cell-build .cell-state').textContent), ['Ready', 'Ready']);
assert.deepEqual(rows().map(r => r.querySelector('.cell-deploy .cell-state').textContent), ['Not deployed', 'Not deployed']);
doc.getElementById('projectFlash').click();
await wait(12);
assert.equal(doc.getElementById('projectBadge').textContent, 'Deploying');
assert.equal(rows()[0].querySelector('.cell-deploy .cell-state').textContent, 'Deploying 45%');
await wait(250);
assert.deepEqual(rows().map(r => r.querySelector('.cell-deploy .cell-state').textContent), ['Done', 'Done']);
assert.deepEqual(rows().map(r => r.querySelector('.cell-link .cell-state').textContent), ['Connected', 'Connected']);
assert.ok(rows().every(r => r.querySelector('.cell-link .cell-state').classList.contains('done')));
assert.match(doc.getElementById('projectDeployStatus').textContent, /Deployed and verified: version 1 runs on 2 boards/);
assert.match(doc.getElementById('projectCheckedBy').textContent, /Checked by this backend on your boards\. This is a software check, not hardware validation/);
assert.equal(doc.getElementById('projectStepDeploy').dataset.state, 'done');
```

In the failure test: `rows()[1].querySelector('.cell-deploy .cell-state').textContent === 'Failed'` with class `failed`, `projectDiagnostics` summary text "Details", retry → `'Done'`. In the application-failed test: links Connected, application line error. Add:

```js
test('status: simulated or unknown boards never read as hardware', ...)
  // DEVICES with A.simulated = true → /with simulated boards\. Nothing here ran on hardware/;
  // a group step whose deviceId is not in devices() → /not listed on this page, so this is not hardware evidence/.
test('status: switching modes during a deployment keeps it polling and the state intact', ...)
  // flash; switch to single after the first poll; wait; switch back → badge 'Verified', rows Done/Connected.
```

- [ ] **Step 2: Run to see them fail**

Run: `npm test -- test/dashboard-projects.test.js`
Expected: `.cell-build .cell-state` not found.

- [ ] **Step 3: Implement**

Per Interfaces; remove the two strips from both pages and `KNOWN_IDS`; rename every "flash" word in copy to deploy (the function names `flash`/`retry` stay for the returned API).

- [ ] **Step 4: Run the suites**

Run: `npm test -- test/dashboard-projects.test.js test/dashboard-dom.test.js && (cd .. && node web-shared/atech-builder.test.js)`
Expected: pass.

- [ ] **Step 5: Commit**

```bash
git add web-shared/atech-projects.js demo1-custom-gatt/web/index.html demo2-bleota-library/web/index.html web-shared/atech-builder.test.js builder/test/dashboard-projects.test.js
git commit -m "feat(dashboard): per-board build, deploy and link status rows; the software-check caveat; deploy vocabulary"
```

---

### Task 7: Developer SDK section, copy pass, docs

**Files:**
- Modify: `web-shared/atech-projects.js` (`renderSdkTransports`, `loadHardwareStatus` text), both `index.html` (copy pass), `MULTI_BOARD_PROJECTS.md` section 7, `README.md` lines 18 and 58, `AI_FIRMWARE_BUILDER.md` where it describes the dashboard
- Test: `builder/test/dashboard-projects.test.js`, the demo `dashboard.test.js` files

**Interfaces:**
- Produces `renderSdkTransports()`: `#sdkTransports` `li` per registry entry "<name>, up to <maxBoards> boards", hidden when the registry failed; `loadHardwareStatus()` writes "No physical two-board run has been recorded yet." or "Runs on two boards: <run>: pass|fail|skipped (<date>); ..." into `#projectHardwareStatus`, hidden on a failed route.

- [ ] **Step 1: Write the failing tests**

```js
test('the Developer SDK card lists the links, the connections this backend offers and the two kinds of verification', async () => {
  const {doc, errors} = await bootDashboard(1, {routes: {'/api/projects': [], '/api/transports': TRANSPORTS, '/api/hardware-acceptance': HARDWARE_PENDING}});
  assert.equal(doc.getElementById('sdkPanel').hidden, false, 'visible in single mode');
  assert.deepEqual([...doc.querySelectorAll('#sdkTransports li')].map(li => li.textContent), ['ESP-NOW, up to 4 boards', 'Wi-Fi LAN, up to 4 boards', 'Bluetooth LE, up to 3 boards']);
  assert.match(doc.getElementById('sdkSoftware').textContent, /compiled[\s\S]*verified by asking the boards/);
  assert.match(doc.getElementById('projectHardwareStatus').textContent, /No physical two-board run has been recorded yet/);
  for (const id of ['sdkReadme', 'sdkApi', 'sdkHeaders', 'sdkExampleEspNow', 'sdkExampleWifi', 'sdkExampleBle']) assert.ok(doc.getElementById(id).href.startsWith('https://github.com/rohanpk2/atech/'));
  assert.deepEqual(errors, []);
});
```

In the Wi-Fi test keep the recorded-runs assertion as `/Runs on two boards: stock: pass \(2026-12-10\); wifi-lan: fail \(2026-12-11\)/`. In the 404 test add `assert.equal(doc.getElementById('sdkTransports').hidden, true)` and `assert.equal(doc.getElementById('sdkPanel').hidden, false)`.

- [ ] **Step 2: Run to see them fail**

Run: `npm test -- test/dashboard-projects.test.js`
Expected: `#sdkTransports li` empty.

- [ ] **Step 3: Implement, then the copy pass**

`renderSdkTransports()` called from `loadTransports()`; `loadHardwareStatus()` texts. Copy pass in both pages (spec 9): shorten the project hint lines the module no longer owns, trim repetition in "How to connect a new board" while keeping every pinned phrase, keep headings. Update `MULTI_BOARD_PROJECTS.md` section 7 to describe the modes, the cards, the topology, the board cards, the rows, the SDK card and the verification columns; `README.md` line 18 ("The dashboard modules shared by both demos: the builder, the multi-board flow, the Developer SDK card.") and line 58 (the panel → "the multi-board flow in the dashboards"); `AI_FIRMWARE_BUILDER.md` wherever it names the panel.

- [ ] **Step 4: Run everything**

Run (from `atech-ble-ota-demos/`): `(cd builder && npm test) 2>&1 | tail -5; (cd vercel-frontend && npm test) 2>&1 | tail -3; node web-shared/atech-builder.test.js; node demo1-custom-gatt/web/dashboard.test.js; node demo2-bleota-library/web/dashboard.test.js`
Expected: builder `fail 0`, frontend `fail 0`, the three structure scripts exit 0.

- [ ] **Step 5: Commit**

```bash
git add web-shared/atech-projects.js demo1-custom-gatt/web/index.html demo2-bleota-library/web/index.html MULTI_BOARD_PROJECTS.md README.md AI_FIRMWARE_BUILDER.md builder/test/dashboard-projects.test.js
git commit -m "feat(dashboard): Developer SDK card with the connections offered and software-versus-hardware verification; plainer copy; docs"
```

---

## Self-review

Spec coverage: modes (T1, T2), first-class flow (T1, T4, T6), four cards (T3), registry-driven (T3, T7), board cards (T5), topology (T4), per-board status (T6), copy (T6 vocabulary, T7 pass), SDK section (T1, T7), verification distinction (T6 checkedBy, T7 columns), production check (finishing step per spec 11), tokens preserved (T1 colour-literal test), functionality preserved (every flow test rewritten, never dropped). Types: `topologyModel` signature identical in T4's unit and jsdom tests; `renderBoards`/`assignBoard` names used once; `DEPLOY_LABELS`, `LINK_LABELS`, `GROUP_BADGES` defined in T6 only. Review Focus items each have a test in T2, T3, T5, T6, T4.
