'use strict';

// Multi-board projects panel, shared by both dashboards (MULTI_BOARD_PROJECTS.md). One prompt is
// planned into boards, roles and a communication contract (previewed before anything is built), the
// plan becomes a project whose role builds are followed with one bar each, boards from the registry
// are assigned to roles, and the whole project is deployed through a group deployment whose steps,
// connectivity and verification are shown, with a retry when a board fails. Every backend call goes
// through the builder's api() helper (same origin, dashboard key); progress is polled, never
// streamed, so the hosted dashboard behaves the same. Nothing here shows code.
(function attachAtechProjects(root) {
  const DEFAULT_POLL_MS = 2000;
  const BUILD_PROGRESS = {queued: 5, generating: 25, repairing: 45, compiling: 65, validating: 85, ready: 100, failed: 100};
  const BUILD_BADGES = {queued: 'Queued', generating: 'Generating', repairing: 'Repairing', compiling: 'Compiling', validating: 'Validating', ready: 'Ready', failed: 'Failed'};
  const GROUP_BADGES = {queued: 'Deploying', deploying: 'Deploying', verifying: 'Verifying', succeeded: 'Verified', failed: 'Failed', cancelled: 'Cancelled', interrupted: 'Interrupted'};
  const GROUP_TONES = {queued: 'working', deploying: 'working', verifying: 'working', succeeded: 'success', failed: 'error', cancelled: 'neutral', interrupted: 'error'};
  const DEPLOY_LABELS = {queued: 'Waiting', deploying: 'Deploying', succeeded: 'Done', failed: 'Failed', skipped: 'Skipped', cancelled: 'Cancelled', interrupted: 'Interrupted'};
  const STEP_CLASSES = {queued: '', deploying: 'active', succeeded: 'done', failed: 'failed', skipped: 'failed', cancelled: 'failed', interrupted: 'failed'};
  const GROUP_RUNNING = ['queued', 'deploying', 'verifying'];
  const GROUP_RETRYABLE = ['failed', 'cancelled', 'interrupted'];
  const BUILD_FINAL = ['ready', 'failed'];
  // One plain sentence per connection the dashboard knows; the registry's summary serves any other id.
  const TRANSPORT_BLURBS = Object.freeze({
    'esp-now': 'Boards talk directly over the radio. No router.',
    'wifi-lan': 'Boards talk over the Wi-Fi network they share.',
    ble: 'Boards talk over Bluetooth, one connecting to the other.',
  });
  // What the cards show when the registry route is unavailable: the planner's own default.
  const FALLBACK_TRANSPORTS = Object.freeze([{id: 'esp-now', name: 'ESP-NOW', maxBoards: 4, requiresWifi: false, requirements: [], whenToUse: '', summary: ''}]);

  const words = list => (list.length <= 1 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);
  const KNOWN_TRANSPORT_NAMES = Object.freeze({'esp-now': 'ESP-NOW', 'wifi-lan': 'Wi-Fi LAN', ble: 'Bluetooth LE'});

  // ---------------------------------------------------------------- the topology model
  // The plan as a picture: the boards as nodes (two side by side, more on a ring), one link per pair
  // carrying the connection's name once, and one arrow per direction the contract uses, labelled with
  // what travels. Pure: the SVG is drawn from this by renderTopology. Coordinates are in a 640-wide box.
  const TOPO_WIDTH = 640, NODE_W = 170, NODE_H = 56, RING_RX = 230, RING_RY = 100, ARROW_GAP = 10, LABEL_MAX = 19;

  // The point on a's box edge in the direction of b.
  function edgePoint(a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    if (!dx && !dy) return {x: a.x, y: a.y};
    const t = Math.min(dx ? (NODE_W / 2) / Math.abs(dx) : Infinity, dy ? (NODE_H / 2) / Math.abs(dy) : Infinity);
    return {x: a.x + dx * t, y: a.y + dy * t};
  }

  function topologyModel(manifest, assignments = {}, names = {}, transportName = null) {
    const boards = (manifest && Array.isArray(manifest.boards) ? manifest.boards : []).filter(b => b && b.role);
    const n = boards.length;
    const height = n <= 2 ? 200 : 300;
    const cx = TOPO_WIDTH / 2, cy = height / 2;
    // One board sits in the middle, two side by side, more on an ellipse wide enough for the boxes.
    const nodes = boards.map((b, i) => {
      let x, y;
      if (n === 1) { x = cx; y = cy; }
      else if (n === 2) { x = i === 0 ? 120 : 520; y = cy; }
      else { const angle = -Math.PI / 2 + (2 * Math.PI * i) / n; x = Math.round(cx + RING_RX * Math.cos(angle)); y = Math.round(cy + RING_RY * Math.sin(angle)); }
      const assigned = assignments && assignments[b.role];
      const label = b.role.length > LABEL_MAX ? `${b.role.slice(0, LABEL_MAX - 3)}...` : b.role;
      return {role: b.role, demo: b.demo, label, sub: assigned ? (names[assigned] || assigned) : `Demo ${b.demo || '?'}`, x, y};
    });
    const byRole = new Map(nodes.map(node => [node.role, node]));
    const transport = transportName || KNOWN_TRANSPORT_NAMES[manifest && manifest.connection] || String((manifest && manifest.connection) || 'ESP-NOW');
    const links = [];
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const p1 = edgePoint(nodes[i], nodes[j]), p2 = edgePoint(nodes[j], nodes[i]);
        links.push({from: nodes[i].role, to: nodes[j].role, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y});
      }
    }
    const directed = new Map();
    const add = (from, to, label) => {
      if (from === to || !byRole.has(from) || !byRole.has(to)) return;
      const key = `${from}>${to}`;
      if (!directed.has(key)) directed.set(key, {from, to, labels: []});
      if (!directed.get(key).labels.includes(label)) directed.get(key).labels.push(label);
    };
    const contract = (manifest && manifest.contract) || {};
    for (const key of Array.isArray(contract.keys) ? contract.keys : []) for (const w of key.writers || []) for (const r of key.readers || []) add(w, r, key.key);
    for (const event of Array.isArray(contract.events) ? contract.events : []) for (const f of event.from || []) for (const t of event.to || []) add(f, t, event.name);
    const arrows = [];
    for (const arrow of directed.values()) {
      const a = byRole.get(arrow.from), b = byRole.get(arrow.to);
      const both = directed.has(`${arrow.to}>${arrow.from}`);
      const p1 = edgePoint(a, b), p2 = edgePoint(b, a);
      // The perpendicular of the pair's fixed orientation (lower index to higher), so the two
      // directions of one pair land on opposite sides of the centre line.
      const forward = nodes.indexOf(a) < nodes.indexOf(b);
      const lo = forward ? a : b, hi = forward ? b : a;
      const dx = hi.x - lo.x, dy = hi.y - lo.y, len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len, ny = dx / len;
      const side = both ? (forward ? -1 : 1) : -1;
      const gap = both ? ARROW_GAP : 0;
      const x1 = p1.x + nx * gap * side, y1 = p1.y + ny * gap * side, x2 = p2.x + nx * gap * side, y2 = p2.y + ny * gap * side;
      arrows.push({from: arrow.from, to: arrow.to, labels: arrow.labels, x1, y1, x2, y2,
                   lx: (x1 + x2) / 2 + nx * 14 * side, ly: (y1 + y2) / 2 + ny * 14 * side + 4});
    }
    const transportLabel = {x: cx, y: height - 10};   // beneath the drawing, clear of every box and arrow
    const travel = arrows.map(a => `${words(a.labels)} travel${a.labels.length === 1 ? 's' : ''} from ${a.from} to ${a.to}`);
    const description = `Topology: ${words(nodes.map(node => node.role))} over ${transport}; ${travel.length ? travel.join('; ') : 'nothing travels between them'}`;
    return {nodes, links, arrows, transport, transportLabel, width: TOPO_WIDTH, height, nodeWidth: NODE_W, nodeHeight: NODE_H, description};
  }

  // The intro line under the heading, per mode.
  const INTRO = {
    single: 'Connect a board, describe what it should do, and deploy.',
    multi: 'Describe what two or more boards should do together. The planner proposes the boards, each one gets its own application, and you deploy to all of them at once.',
  };

  function mount({doc, win, api, log = () => {}, devices = () => [], demo, pollMs = DEFAULT_POLL_MS}) {
    const $ = id => doc.getElementById(id);
    const panel = $('projectsPanel');
    if (!panel || typeof api !== 'function') return null;
    const timers = win || root;
    const state = {projects: [], project: null, rev: null, revision: null, manifest: null, prompt: '', group: null, busy: false,
                   revisionTimer: null, groupTimer: null, rows: new Map(), transports: [], registryOk: false, transport: '', mode: 'single', boardsSignature: null, boardsTimer: null, revisionGeneration: 0, groupGeneration: 0};
    const MODE_KEY = `atechMode${demo}`;
    const json = body => ({method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
    const el = (tag, className, text) => {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };

    function setBadge(text, tone = 'neutral') {
      $('projectBadge').textContent = text;
      $('projectBadge').className = `badge ${tone}`;
    }

    function setStatus(text, tone = 'neutral') {
      $('projectStatus').textContent = text;
      $('projectStatus').className = `state ${tone}`;
      $('projectStatus').hidden = !text;
    }

    function setBusy(flag) {
      state.busy = flag;
      $('projectPlan').disabled = flag;
      $('projectCreate').disabled = flag || !state.manifest || Boolean(state.project);   // one project per plan
    }

    async function readJson(response) {
      try { return await response.json(); } catch (_) { return {}; }
    }

    // ---------------------------------------------------------------- modes
    // Two flows share the page; one shows at a time. The hash (#multi-board, #single-board) names a
    // mode for a link, else the browser's stored choice, else single. Storage may be unavailable.
    function storedMode() {
      try { return win.localStorage.getItem(MODE_KEY); } catch (_) { return null; }
    }

    function initialMode() {
      const hash = String((win.location && win.location.hash) || '');
      if (hash === '#multi-board') return 'multi';
      if (hash === '#single-board') return 'single';
      const stored = storedMode();
      return stored === 'multi' || stored === 'single' ? stored : 'single';
    }

    function setMode(mode) {
      state.mode = mode === 'multi' ? 'multi' : 'single';
      $('modeSingle').setAttribute('aria-pressed', String(state.mode === 'single'));
      $('modeMulti').setAttribute('aria-pressed', String(state.mode === 'multi'));
      $('singleFlow').hidden = state.mode === 'multi';
      panel.hidden = state.mode !== 'multi';
      doc.body.dataset.mode = state.mode;
      $('introLine').textContent = INTRO[state.mode];
      try { win.localStorage.setItem(MODE_KEY, state.mode); } catch (_) { /* private mode: the choice lasts this page only */ }
      onModeChanged();
    }

    // The board cards follow the registry only while the multi-board flow is on screen.
    function onModeChanged() {
      if (state.mode === 'multi') { renderBoards(true); startBoardsPolling(); } else stopBoardsPolling();
    }

    // ---------------------------------------------------------------- connections (the transport registry)
    function transportNamed(id) {
      const found = state.transports.find(t => t.id === id);
      return found ? found.name : (id === 'esp-now' ? 'ESP-NOW' : id === 'wifi-lan' ? 'Wi-Fi LAN' : id === 'ble' ? 'Bluetooth LE' : String(id || 'ESP-NOW'));
    }

    // The hint repeats the registry's requirements word for word: they are the backend's statement
    // of what a connection needs, not something the dashboard paraphrases.
    function renderTransportHint() {
      const chosen = state.transports.find(t => t.id === state.transport) || null;
      if (!chosen) {
        $('projectTransportHint').textContent = 'The planner picks the connection from your request (ESP-NOW unless the request asks for the Wi-Fi network or Bluetooth). Choose one to insist on it.';
        return;
      }
      const needs = (chosen.requirements || []).length ? `${chosen.name} needs ${chosen.requirements.join('; ')}.` : `${chosen.name}.`;
      $('projectTransportHint').textContent = `${needs} ${chosen.whenToUse || ''}`.trim();
    }

    function chooseTransport(id) {
      state.transport = state.transports.some(t => t.id === id) ? id : '';
      for (const card of $('projectTransports').querySelectorAll('.method')) {
        const on = card.dataset.transport === state.transport;
        card.classList.toggle('selected', on);
        card.setAttribute('aria-pressed', String(on));
      }
      renderTransportHint();
    }

    // Auto first, then one card per registry entry in the registry's order. Name, board limit and
    // the Wi-Fi need come from the registry; the one-line blurb is the dashboard's for the ids it knows.
    function renderTransportCards() {
      const group = $('projectTransports');
      group.replaceChildren();
      const card = (id, name, blurb, facts) => {
        const button = el('button', 'method');
        button.type = 'button';
        button.dataset.transport = id;
        button.setAttribute('aria-pressed', 'false');
        button.append(el('strong', '', name), el('small', '', [blurb, ...facts].filter(Boolean).join(' ')));
        button.addEventListener('click', () => { chooseTransport(id); });
        group.append(button);
      };
      card('', 'Auto', 'The planner picks the connection from your request.', []);
      for (const t of state.transports) {
        card(t.id, t.name, TRANSPORT_BLURBS[t.id] || t.summary || '', [t.maxBoards ? `Up to ${t.maxBoards} boards.` : '', t.requiresWifi ? 'Needs Wi-Fi.' : '']);
      }
    }

    async function loadTransports() {
      try {
        const response = await api('/api/transports');
        const body = response.ok ? await readJson(response) : null;
        state.transports = Array.isArray(body) ? body.filter(t => t && t.id) : [];
      } catch (_) { state.transports = []; }
      state.registryOk = state.transports.length > 0;
      if (!state.registryOk) state.transports = FALLBACK_TRANSPORTS.map(t => ({...t}));
      renderTransportCards();
      chooseTransport('');
      renderSdkTransports();
    }

    // The Developer SDK card's list of connections this backend offers, from the registry.
    function renderSdkTransports() {
      const list = $('sdkTransports');
      list.replaceChildren();
      for (const t of state.registryOk ? state.transports : []) list.append(el('li', '', `${t.name}, up to ${t.maxBoards} boards`));
      list.hidden = !state.registryOk;
      list.parentElement.hidden = !state.registryOk;   // no heading over an empty column
    }

    // "Validated on hardware" in the Developer SDK card: the physical two-board runs' record, never a
    // simulated result.
    async function loadHardwareStatus() {
      const node = $('projectHardwareStatus');
      try {
        const response = await api('/api/hardware-acceptance');
        if (!response.ok) { node.hidden = true; return; }
        const status = await readJson(response);
        node.hidden = false;
        if (status.pending || !Array.isArray(status.runs) || !status.runs.length) {
          node.textContent = 'No physical two-board run has been recorded yet.';
          return;
        }
        const parts = status.runs.map(r => `${r.run}: ${r.skipped ? 'skipped' : r.ok ? 'pass' : 'fail'}${r.startedAt ? ` (${String(r.startedAt).slice(0, 10)})` : ''}`);
        node.textContent = `Runs on two boards: ${parts.join('; ')}.`;
      } catch (_) { node.hidden = true; }
      finally { node.parentElement.hidden = node.hidden; }   // no heading over an empty column
    }

    // ---------------------------------------------------------------- the plan
    const SVG_NS = 'http://www.w3.org/2000/svg';
    function svgEl(tag, attrs = {}, text) {
      const node = doc.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function boardNames() {
      const names = {};
      for (const d of devices() || []) if (d && d.id) names[d.id] = d.name && d.name !== d.id ? d.name : d.id;
      return names;
    }

    function renderTopology(model) {
      const host = $('projectTopology');
      const note = $('projectTopologyNote');
      host.replaceChildren();
      if (!model || !model.nodes.length) { host.hidden = true; note.hidden = true; return; }
      const svg = svgEl('svg', {viewBox: `0 0 ${model.width} ${model.height}`, width: '100%', role: 'img', 'aria-label': model.description});
      svg.append(svgEl('title', {}, model.description));
      const defs = svgEl('defs');
      const marker = svgEl('marker', {id: 'arrowhead', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto'});
      marker.append(svgEl('path', {class: 'arrowhead', d: 'M 0 0 L 10 5 L 0 10 z'}));
      defs.append(marker);
      svg.append(defs);
      // Lines first, boxes over them, words last so nothing covers a label.
      for (const link of model.links) svg.append(svgEl('line', {class: 'link', x1: link.x1, y1: link.y1, x2: link.x2, y2: link.y2}));
      for (const arrow of model.arrows) svg.append(svgEl('line', {class: 'arrow', x1: arrow.x1, y1: arrow.y1, x2: arrow.x2, y2: arrow.y2, 'marker-end': 'url(#arrowhead)'}));
      for (const node of model.nodes) {
        svg.append(svgEl('rect', {class: 'node', x: node.x - NODE_W / 2, y: node.y - NODE_H / 2, width: NODE_W, height: NODE_H, rx: 10}));
        svg.append(svgEl('text', {class: 'node-label', x: node.x, y: node.y - 4, 'text-anchor': 'middle'}, node.label));
        svg.append(svgEl('text', {class: 'node-sub', x: node.x, y: node.y + 16, 'text-anchor': 'middle'}, node.sub));
      }
      for (const arrow of model.arrows) svg.append(svgEl('text', {class: 'arrow-label', x: arrow.lx, y: arrow.ly, 'text-anchor': 'middle'}, arrow.labels.join(', ')));
      svg.append(svgEl('text', {class: 'transport', x: model.transportLabel.x, y: model.transportLabel.y, 'text-anchor': 'middle'}, model.transport));
      host.append(svg);
      host.hidden = false;
      note.textContent = `Boards talk over ${model.transport}. Arrows show what travels and in which direction.`;
      note.hidden = false;
    }

    function renderTitle() {
      $('projectTitle').textContent = (state.project && state.project.name) || (state.manifest && state.manifest.name) || 'New project';
    }

    // The four step markers: describe, plan, assign, deploy.
    function setStep(id, value) {
      const node = $(id);
      if (node) node.dataset.state = value;
    }

    function renderSteps() {
      const project = state.project;
      const planned = Boolean(state.manifest);
      const roles = project ? (project.roles || []) : [];
      const assignedAll = Boolean(project) && roles.length > 0 && roles.every(r => (project.assignments || {})[r.role]);
      const allReady = Boolean(project && state.revision) && roles.every(r => (buildOf(r.role) || {}).state === 'ready');
      const deployed = Boolean(state.group && state.group.state === 'succeeded' && state.group.rev === state.rev);
      setStep('projectStepDescribe', planned || project ? 'done' : 'active');
      setStep('projectStepPlan', project ? 'done' : planned ? 'active' : 'todo');
      setStep('projectStepAssign', assignedAll ? 'done' : project ? 'active' : 'todo');
      setStep('projectStepDeploy', deployed ? 'done' : allReady && assignedAll ? 'active' : 'todo');
    }

    function renderPreview(manifest, errors = []) {
      const preview = $('projectPreview');
      const boards = $('projectPreviewBoards');
      const contract = $('projectPreviewContract');
      boards.replaceChildren();
      contract.replaceChildren();
      renderTitle();
      renderSteps();
      if (!manifest) { preview.hidden = true; renderTopology(null); return; }
      preview.hidden = false;
      $('projectPreviewName').textContent = manifest.summary ? `${manifest.name}: ${manifest.summary}` : String(manifest.name || 'Project');
      renderTopology(topologyModel(manifest, state.project ? state.project.assignments || {} : {}, boardNames(), transportNamed(manifest.connection)));
      (manifest.boards || []).forEach((board, index) => {
        const row = el('div', 'project-board');
        const head = el('div', 'project-role-head');
        head.append(el('strong', '', board.role), el('span', 'hint', board.description || ''));
        row.append(head);
        const chips = el('div', 'project-chips');
        for (const item of board.hardware || []) chips.append(el('span', 'chip', item));
        if (!(board.hardware || []).length) chips.append(el('span', 'hint', 'no hardware beyond the board itself'));
        row.append(chips, el('span', 'hint', `Board ${index + 1} of ${manifest.boards.length}, Demo ${board.demo}, over ${transportNamed(manifest.connection)}`));
        boards.append(row);
      });
      const keys = manifest.contract && Array.isArray(manifest.contract.keys) ? manifest.contract.keys : [];
      const events = manifest.contract && Array.isArray(manifest.contract.events) ? manifest.contract.events : [];
      if (keys.length) {
        contract.append(el('h4', '', 'Shared state'));
        const table = el('table');
        const head = el('tr');
        for (const label of ['key', 'type', 'written by', 'read by']) head.append(el('th', '', label));
        table.append(head);
        for (const key of keys) {
          const tr = el('tr');
          tr.append(el('td', 'mono', key.key), el('td', '', key.type), el('td', '', (key.writers || []).join(', ')), el('td', '', (key.readers || []).join(', ')));
          table.append(tr);
        }
        contract.append(table);
      }
      if (events.length) {
        contract.append(el('h4', '', 'Events'));
        const table = el('table');
        const head = el('tr');
        for (const label of ['event', 'from', 'to']) head.append(el('th', '', label));
        table.append(head);
        for (const event of events) {
          const tr = el('tr');
          tr.append(el('td', 'mono', event.name), el('td', '', (event.from || []).join(', ')), el('td', '', (event.to || []).join(', ')));
          table.append(tr);
        }
        contract.append(table);
      }
      if (!keys.length && !events.length) contract.append(el('p', 'hint', 'The boards share nothing: this plan cannot be built as a project.'));
      if (errors.length) {
        const note = el('div', 'note');
        note.append(el('strong', '', 'Why this plan cannot be built'));
        for (const error of errors) note.append(el('div', '', error.message || String(error)));
        contract.append(note);
      }
    }

    async function plan() {
      const prompt = $('projectPrompt').value.trim();
      if (!prompt) { setStatus('Describe what the boards should do together, then click Plan.', 'error'); return; }
      setBusy(true);
      setBadge('Planning', 'working');
      setStatus('Planning the boards, their roles and what they share.', 'working');
      try {
        const chosenTransport = state.transport || '';
        const response = await api('/api/projects/plan', json(chosenTransport ? {prompt, dryRun: true, transport: chosenTransport} : {prompt, dryRun: true}));
        const body = await readJson(response);
        if (response.ok && body.manifest) {
          // A new plan is a new project: whatever was on screen steps aside.
          stopTimers();
          state.project = null;
          state.rev = null;
          state.revision = null;
          state.group = null;
          state.rows.clear();
          state.manifest = body.manifest;
          state.prompt = prompt;
          renderRoles();
          renderGroup();
          renderBoards(true);
          renderList();
          renderPreview(body.manifest);
          setBadge('Plan ready', 'neutral');
          const count = (body.manifest.boards || []).length;
          setStatus(`${count} board${count === 1 ? '' : 's'} planned. Review the roles and the shared state, then create and build.`, 'success');
        } else {
          state.manifest = null;
          renderPreview(body.manifest || null, Array.isArray(body.errors) ? body.errors : []);
          setBadge('Refused', 'error');
          setStatus(body.error || `Planning failed (HTTP ${response.status}).`, 'error');
        }
      } catch (error) {
        state.manifest = null;
        setBadge('Refused', 'error');
        setStatus(`Planning failed: ${error.message}`, 'error');
      } finally { setBusy(false); }
    }

    async function create() {
      const prompt = state.prompt || $('projectPrompt').value.trim();
      if (!prompt) { setStatus('Plan the project first.', 'error'); return; }
      if (!state.manifest) { setStatus('Plan the project first, then create what the plan shows.', 'error'); return; }
      setBusy(true);
      setBadge('Building', 'working');
      setStatus('Creating the project and generating each board\'s application.', 'working');
      try {
        // The manifest the user reviewed is what gets built: no second plan.
        const response = await api('/api/projects/plan', json({manifest: state.manifest, prompt}));
        const body = await readJson(response);
        if (response.status === 202 && body.project) {
          adopt(body.project, body.rev, body.manifest || state.manifest);
          log(`Project ${body.project.name} created; building ${Object.keys(body.builds || {}).length} board application(s).`, 'PROJECT', 'success');
          setStatus('Building one application per board. Assign the boards while the builds run.', 'working');
          startRevisionPolling();
          refreshList();
        } else {
          renderPreview(body.manifest || state.manifest, Array.isArray(body.errors) ? body.errors : []);
          setBadge('Refused', 'error');
          setStatus(body.error || `The project could not be created (HTTP ${response.status}).`, 'error');
        }
      } catch (error) {
        setBadge('Refused', 'error');
        setStatus(`The project could not be created: ${error.message}`, 'error');
      } finally { setBusy(false); }
    }

    // ---------------------------------------------------------------- the project and its builds
    function stopTimers() {
      if (state.revisionTimer) timers.clearTimeout(state.revisionTimer);
      if (state.groupTimer) timers.clearTimeout(state.groupTimer);
      state.revisionTimer = null;
      state.groupTimer = null;
    }

    // A project becomes the one on screen: its plan, its latest (or given) revision, its boards.
    function adopt(project, rev, manifest) {
      stopTimers();
      state.project = project;
      state.rev = rev || (project.revisions && project.revisions.length ? project.revisions[project.revisions.length - 1].rev : null);
      state.revision = null;
      state.group = null;
      state.manifest = manifest || (project.plan && project.plan.manifest) || null;
      state.rows.clear();
      state.prompt = (project.plan && project.plan.prompt) || '';
      $('projectPrompt').value = state.prompt || $('projectPrompt').value;
      renderPreview(state.manifest);
      renderRoles();
      renderBoards(true);
      renderGroup();
      renderList();
      setBusy(false);
    }

    function buildOf(role) {
      return state.revision && state.revision.builds ? state.revision.builds[role] || null : null;
    }

    // ---------------------------------------------------------------- the boards (step 3)
    const ago = iso => (root.AtechBuilder && typeof root.AtechBuilder.formatAgo === 'function' ? root.AtechBuilder.formatAgo(iso) : String(iso || ''));

    // The paired boards of this page's demo, plus a placeholder for an assigned board the registry no
    // longer lists (it keeps its role until the user moves it).
    function boardsForDemo() {
      const list = (devices() || []).filter(d => d && d.id && d.paired !== false && (!d.demo || !demo || Number(d.demo) === Number(demo)));
      const assignments = (state.project && state.project.assignments) || {};
      for (const id of Object.values(assignments)) {
        if (id && !list.some(d => d.id === id)) list.push({id, name: id, missing: true});
      }
      return list;
    }

    function roleOf(deviceId) {
      const assignments = (state.project && state.project.assignments) || {};
      return Object.keys(assignments).find(role => assignments[role] === deviceId) || '';
    }

    // A board can only run a role of its own demo; a board the page knows nothing about may run any.
    function rolesFor(board) {
      return ((state.project && state.project.roles) || []).filter(r => board.missing || !r.demo || !board.demo || Number(r.demo) === Number(board.demo));
    }

    function presenceLine(board, wifiProject) {
      if (board.missing) return 'Not in the list of paired boards.';
      const wifi = (board.identity && board.identity.wifi) || {};
      let line;
      if (board.simulated) line = board.online ? 'Online (simulated by the backend)' : 'Offline (simulated by the backend)';
      else if (!board.online) line = 'Offline';
      else if (board.via === 'cloud' || (board.cloud && board.cloud.registered && !board.host)) line = `Online via the cloud${board.cloud && board.cloud.lastSeenAt ? `, seen ${ago(board.cloud.lastSeenAt)}` : ''}`;
      else if (wifi.connected !== false && wifi.ip) line = `Online over Wi-Fi at ${wifi.ip}`;
      else line = 'Online';
      if (wifiProject && wifi.connected === false) line += ', not on Wi-Fi';
      return line;
    }

    // What shapes a card (not the clock: a cloud board's "seen" time changes every report), so a poll
    // rebuilds the cards only on a real change and never tears down a picker the user is in.
    function boardsSignature(boards) {
      const project = state.project;
      return JSON.stringify([(project.roles || []).map(r => [r.role, r.demo]), project.assignments || {}, project.transport, boards.map(b => {
        const wifi = (b.identity && b.identity.wifi) || {};
        return [b.id, b.name, b.online, b.simulated, b.via, b.missing, b.demo, wifi.connected, wifi.ip, b.cloud && b.cloud.registered, b.host];
      })]);
    }

    function cardOf(deviceId) {
      return [...$('projectBoards').querySelectorAll('.board-card')].find(card => card.dataset.id === deviceId) || null;
    }

    function focusBoard(deviceId) {
      const card = cardOf(deviceId);
      const select = card ? card.querySelector('select') : null;
      if (select) select.focus();
    }

    function renderBoards(force = false) {
      const container = $('projectBoards');
      if (!state.project) { container.replaceChildren(); state.boardsSignature = null; renderAssignHint([]); return; }
      const boards = boardsForDemo();
      const wifiProject = state.project.transport === 'wifi-lan';
      const signature = boardsSignature(boards);
      const inUse = doc.activeElement && doc.activeElement !== doc.body && container.contains(doc.activeElement);
      if (signature === state.boardsSignature || (!force && inUse)) {
        // The words follow the registry in place; a structural change waits until the picker is left.
        for (const board of boards) {
          const card = cardOf(board.id);
          if (card) card.querySelector('.presence').textContent = presenceLine(board, wifiProject);
        }
        return;
      }
      state.boardsSignature = signature;
      container.replaceChildren();
      for (const board of boards) {
        const card = el('div', `board-card${board.missing ? ' missing' : ''}`);
        card.dataset.id = board.id;
        const head = el('div', 'board-name');
        const dot = el('span', `dot ${board.missing ? 'unknown' : board.online ? 'online' : 'offline'}`);
        dot.setAttribute('aria-hidden', 'true');
        head.append(dot, el('strong', '', board.missing ? 'Unknown board' : (board.name && board.name !== board.id ? board.name : board.id)));
        const pick = el('label');
        pick.append(el('span', '', 'Runs'));
        const select = el('select');
        const none = el('option', '', 'No role');
        none.value = '';
        select.append(none);
        for (const role of rolesFor(board)) {
          const option = el('option', '', role.role);
          option.value = role.role;
          select.append(option);
        }
        const current = roleOf(board.id);
        if (current && ![...select.options].some(o => o.value === current)) {
          const option = el('option', '', current);
          option.value = current;
          select.append(option);
        }
        select.value = current;
        select.addEventListener('change', () => { select.disabled = true; assignBoard(board.id, select.value); });
        pick.append(select);
        card.append(head, el('span', 'mono', board.id), el('span', 'presence', presenceLine(board, wifiProject)), pick);
        container.append(card);
      }
      renderAssignHint(boards);
    }

    function renderAssignHint(boards) {
      const hint = $('projectAssignHint');
      const go = $('projectGoSingle');
      go.hidden = true;
      if (!state.project) { hint.textContent = 'Create the project first; the boards are assigned while the applications build.'; return; }
      if (!boards.length) { hint.textContent = 'No paired boards yet. Connect a board in Single board mode, then come back.'; go.hidden = false; return; }
      const assignments = state.project.assignments || {};
      const roles = state.project.roles || [];
      const elsewhere = roles.filter(r => r.demo && demo && Number(r.demo) !== Number(demo) && !assignments[r.role]);
      const missing = roles.filter(r => !assignments[r.role] && !elsewhere.includes(r));
      const parts = [];
      if (missing.length) parts.push(`Give a board to ${words(missing.map(r => `"${r.role}"`))} before deploying.`);
      for (const r of elsewhere) parts.push(`Role "${r.role}" is a Demo ${r.demo} board: assign it from the Demo ${r.demo} dashboard.`);
      hint.textContent = parts.length ? parts.join(' ') : 'Every role has a board.';
    }

    // A board moves to a role: its previous role is cleared first, then the role is taken (a role held
    // by another board moves to this one; the backend overwrites). "No role" clears the board's role.
    // Whatever the backend ended up holding is what the screen shows, even when the second step failed.
    async function assignBoard(deviceId, role) {
      if (!state.project) return;
      const previous = roleOf(deviceId);
      const name = boardLabel(deviceId);
      const post = body => api(`/api/projects/${state.project.id}/assign`, json(body));
      let changed = false;
      let cleared = '';
      try {
        if (previous && previous !== role) {
          const response = await post({role: previous, deviceId: null});
          const body = await readJson(response);
          if (!response.ok) { setStatus(body.error || `The board could not be moved (HTTP ${response.status}).`, 'error'); return; }
          state.project = body;
          changed = true;
          cleared = `${name} no longer runs "${previous}"`;
        }
        if (role) {
          const response = await post({role, deviceId});
          const body = await readJson(response);
          if (!response.ok) {
            setStatus(`${cleared ? `${cleared} and ` : `${name} `}could not take "${role}": ${body.error || `HTTP ${response.status}`}.`, 'error');
            return;
          }
          state.project = body;
          changed = true;
          setStatus(`${name} will run the "${role}" application.`, 'neutral');
        } else setStatus(`${name} has no role.`, 'neutral');
      } catch (error) {
        setStatus(`${cleared ? `${cleared}; ` : ''}the board could not be assigned: ${error.message}`, 'error');
      } finally {
        if (changed) { renderRoles(); renderList(); renderPreview(state.manifest); }
        renderBoards(true);
        focusBoard(deviceId);
      }
    }

    function startBoardsPolling() {
      if (state.boardsTimer) return;
      const tick = () => {
        state.boardsTimer = null;
        if (state.mode !== 'multi') return;
        renderBoards();
        state.boardsTimer = timers.setTimeout(tick, pollMs);
      };
      state.boardsTimer = timers.setTimeout(tick, pollMs);
    }

    function stopBoardsPolling() {
      if (state.boardsTimer) timers.clearTimeout(state.boardsTimer);
      state.boardsTimer = null;
    }

    function renderRoles() {
      const container = $('projectRoles');
      const project = state.project;
      if (!project) {
        container.replaceChildren();
        state.rows.clear();
        $('projectProgress').hidden = true;
        $('projectFlash').hidden = true;
        renderBoards(true);
        return;
      }
      const roles = project.roles || [];
      if (state.rows.size !== roles.length || roles.some(r => !state.rows.has(r.role))) {
        container.replaceChildren();
        state.rows.clear();
        for (const role of roles) {
          const row = el('div', 'board-row');
          row.dataset.role = role.role;
          const cell = (kind, label) => { const node = el('div', `cell cell-${kind}`); node.dataset.label = label; return node; };
          const roleCell = cell('role', 'Role');
          const board = el('span', '', '');
          roleCell.append(el('strong', '', role.role), board);
          const buildCell = cell('build', 'Build');
          const badge = el('span', 'cell-state', 'Queued');
          const bar = el('div', 'progress working');
          bar.setAttribute('role', 'progressbar');
          bar.setAttribute('aria-label', `Build of ${role.role}`);
          bar.setAttribute('aria-valuemin', '0');
          bar.setAttribute('aria-valuemax', '100');
          bar.append(el('div'));
          const stage = el('span', '', '');
          buildCell.append(badge, bar, stage);
          const deployCell = cell('deploy', 'Deploy');
          const deployState = el('span', 'cell-state', 'Not deployed');
          deployCell.append(deployState);
          const linkCell = cell('link', 'Link');
          const linkState = el('span', 'cell-state', 'Not checked');
          linkCell.append(linkState);
          row.append(roleCell, buildCell, deployCell, linkCell);
          container.append(row);
          state.rows.set(role.role, {row, board, badge, bar, stage, deployState, linkState});
        }
      }
      let total = 0;
      let failed = false;
      let allReady = true;
      for (const role of roles) {
        const parts = state.rows.get(role.role);
        const build = buildOf(role.role);
        const buildState = build && build.state ? build.state : 'queued';
        const percent = BUILD_PROGRESS[buildState] || 5;
        total += percent;
        if (buildState === 'failed') failed = true;
        if (buildState !== 'ready') allReady = false;
        parts.badge.textContent = BUILD_BADGES[buildState] || 'Queued';
        parts.badge.className = `cell-state ${buildState === 'ready' ? 'done' : buildState === 'failed' ? 'failed' : 'active'}`;
        parts.board.textContent = boardLabel((project.assignments || {})[role.role]);
        parts.bar.className = `progress ${buildState === 'ready' ? 'success' : buildState === 'failed' ? 'error' : 'working'}`;
        parts.bar.firstChild.style.width = `${percent}%`;
        parts.bar.setAttribute('aria-valuenow', String(percent));
        parts.stage.textContent = build
          ? (buildState === 'failed' ? `Build failed: ${build.error || 'unknown error'}` : buildState === 'ready' ? `${build.appName || 'Application'} ready.` : `${build.stage || BUILD_BADGES[buildState]}.`)
          : 'Waiting for the build to start.';
        if (build && build.buildId) parts.stage.title = `build ${build.buildId}`; else parts.stage.removeAttribute('title');
      }
      const overall = roles.length ? Math.round(total / roles.length) : 0;
      const progress = $('projectProgress');
      progress.hidden = false;
      progress.className = `progress ${failed ? 'error' : allReady ? 'success' : 'working'}`;
      progress.setAttribute('aria-valuenow', String(overall));
      $('projectProgressBar').style.width = `${overall}%`;
      if (state.revision && !state.group) {   // once a group deployment exists, the badge is its
        if (failed) setBadge('Build failed', 'error');
        else if (allReady) setBadge('Built', 'success');
      }
      renderBoards();
      renderGroupCells();
      renderFlash();
      renderSteps();
    }

    function unassignedRoles() {
      const assignments = (state.project && state.project.assignments) || {};
      return ((state.project && state.project.roles) || []).map(r => r.role).filter(role => !assignments[role]);
    }

    function renderFlash() {
      const button = $('projectFlash');
      if (!state.project || !state.revision) { button.hidden = true; return; }
      const roles = state.project.roles || [];
      const allReady = roles.every(r => (buildOf(r.role) || {}).state === 'ready');
      const validation = state.revision.validation || {ok: true};
      const missing = unassignedRoles();
      const running = Boolean(state.group && GROUP_RUNNING.includes(state.group.state));
      button.hidden = false;
      button.disabled = state.busy || running || !allReady || !validation.ok || missing.length > 0;
      if (state.group) return;   // the deployment's own line takes over
      const status = $('projectDeployStatus');
      status.hidden = false;
      status.className = 'state neutral';
      if (!allReady) status.textContent = 'Deploying becomes available when every application is ready.';
      else if (!validation.ok) status.textContent = `The applications do not agree on the shared state: ${(validation.problems || []).map(p => p.message || p).join('; ')}`;
      else if (missing.length) status.textContent = 'Give every role a board in step 3, then deploy.';
      else status.textContent = `Every role has a board. Deploy to put version ${state.rev} on ${roles.length} board${roles.length === 1 ? '' : 's'} and check that they talk.`;
    }

    function startRevisionPolling() {
      if (state.revisionTimer) timers.clearTimeout(state.revisionTimer);
      const projectId = state.project.id;
      const rev = state.rev;
      const generation = ++state.revisionGeneration;   // a newer loop retires this one
      const live = () => generation === state.revisionGeneration && state.project && state.project.id === projectId && state.rev === rev;
      const tick = async () => {
        if (!live()) return;
        try {
          const response = await api(`/api/projects/${projectId}/revisions/${rev}`);
          if (!live()) return;
          if (response.ok) {
            state.revision = await readJson(response);
            renderRoles();
            const builds = Object.values(state.revision.builds || {});
            if (builds.length && builds.every(b => BUILD_FINAL.includes(b.state))) {
              state.revisionTimer = null;
              if (!builds.every(b => b.state === 'ready')) setStatus('A build failed. Read its row above, then plan again.', 'error');
              else if (!state.group) setStatus(unassignedRoles().length ? 'Every application is ready. Give every role a board in step 3, then deploy.' : 'Every application is ready. Deploy when the boards are online.', 'success');
              return;
            }
          }
        } catch (_) { /* one failed poll never stops the loop */ }
        if (live()) state.revisionTimer = timers.setTimeout(tick, pollMs);
      };
      tick();
    }

    // ---------------------------------------------------------------- the group deployment (deploy to the boards)
    async function flash() {
      if (!state.project || !state.rev) return;
      setBusy(true);
      renderFlash();
      try {
        const response = await api(`/api/projects/${state.project.id}/revisions/${state.rev}/deploy`, json({}));
        const body = await readJson(response);
        if (response.status === 202 && body.group) {
          state.group = body.group;
          setBadge('Deploying', 'working');
          setStatus('', 'neutral');
          log(`Deploying project ${state.project.name} version ${state.rev} to ${body.group.steps.length} board(s).`, 'PROJECT', 'neutral');
          renderGroup();
          startGroupPolling();
        } else {
          setStatus(body.error || `The project could not be deployed (HTTP ${response.status}).`, 'error');
        }
      } catch (error) { setStatus(`The project could not be deployed: ${error.message}`, 'error'); }
      finally { setBusy(false); renderFlash(); }
    }

    async function retry() {
      if (!state.group) return;
      setBusy(true);
      try {
        const response = await api(`/api/group-deployments/${state.group.id}/retry`, json({}));
        const body = await readJson(response);
        if (response.status === 202 && body && body.id) {
          state.group = body;
          setBadge('Deploying', 'working');
          renderGroup();
          startGroupPolling();
        } else {
          setStatus(body.error || `The retry was refused (HTTP ${response.status}).`, 'error');
        }
      } catch (error) { setStatus(`The retry failed: ${error.message}`, 'error'); }
      finally { setBusy(false); renderFlash(); }
    }

    function startGroupPolling() {
      if (state.groupTimer) timers.clearTimeout(state.groupTimer);
      const group = state.group;
      const generation = ++state.groupGeneration;
      const tick = async () => {
        if (generation !== state.groupGeneration || !state.group || state.group.id !== group.id) return;
        try {
          const response = await api(`/api/group-deployments/${group.id}`);
          if (generation !== state.groupGeneration) return;
          if (response.ok) {
            state.group = await readJson(response);
            renderGroup();
            if (!GROUP_RUNNING.includes(state.group.state)) {
              state.groupTimer = null;
              refreshProject();
              return;
            }
          }
        } catch (_) { /* one failed poll never stops the loop */ }
        if (generation === state.groupGeneration) state.groupTimer = timers.setTimeout(tick, pollMs);
      };
      tick();
    }

    async function refreshProject() {
      if (!state.project) return;
      try {
        const response = await api(`/api/projects/${state.project.id}`);
        if (response.ok) { state.project = await readJson(response); renderRoles(); renderBoards(true); renderList(); }
      } catch (_) { /* the list is a convenience */ }
    }

    // A board's name for the rows and the deployment line: the registry's name, else its id.
    function boardLabel(deviceId) {
      if (!deviceId) return 'no board yet';
      const found = (devices() || []).find(d => d && d.id === deviceId);
      return found && found.name && found.name !== found.id ? found.name : deviceId;
    }

    // What the verification said about one board's link, as a chip.
    function linkState(board) {
      if (!board) return ['Unknown', ''];
      if (board.ok) return ['Connected', 'done'];
      if (board.error) return ['Unreachable', 'failed'];
      if (board.paired && !board.connected) return ['Paired but not talking', 'active'];
      if (!board.paired) return ['Not paired', 'failed'];
      if (board.peer && board.peerRole == null) return ['Stranger', 'failed'];
      return ['Old version', 'failed'];
    }

    // The Deploy and Link cells of every row follow the group deployment; without one they rest.
    function renderGroupCells() {
      const group = state.group;
      const boards = group && group.verification && group.verification.connectivity && group.verification.connectivity.boards ? group.verification.connectivity.boards : null;
      for (const [role, parts] of state.rows) {
        const step = group ? (group.steps || []).find(st => st.role === role) : null;
        if (!step) {
          parts.deployState.textContent = 'Not deployed';
          parts.deployState.className = 'cell-state';
          parts.linkState.textContent = 'Not checked';
          parts.linkState.className = 'cell-state';
          parts.linkState.removeAttribute('title');
          continue;
        }
        parts.deployState.textContent = step.state === 'deploying' ? `Deploying ${step.percent || 0}%` : DEPLOY_LABELS[step.state] || step.state;
        parts.deployState.className = `cell-state ${STEP_CLASSES[step.state] || ''}`.trim();
        const board = boards ? boards[step.deviceId] : null;
        const [label, cls] = boards ? linkState(board) : ['Not checked', ''];
        parts.linkState.textContent = label;
        parts.linkState.className = `cell-state ${cls}`.trim();
        if (board && board.error) parts.linkState.title = board.error; else parts.linkState.removeAttribute('title');
      }
    }

    // What the result is evidence of: the page judges from its own board list and never claims
    // hardware when it cannot see the board.
    function renderCheckedBy(group) {
      const node = $('projectCheckedBy');
      if (!group || !group.verification) { node.hidden = true; return; }
      const known = devices() || [];
      const records = (group.steps || []).map(step => known.find(d => d && d.id === step.deviceId) || null);
      if (records.some(r => r && r.simulated)) node.textContent = 'Checked by this backend with simulated boards. Nothing here ran on hardware.';
      else if (records.some(r => !r)) node.textContent = 'Checked by this backend. One or more boards are not listed on this page, so this is not hardware evidence.';
      else node.textContent = 'Checked by this backend on your boards. This is a software check, not hardware validation.';
      node.hidden = false;
    }

    function renderGroup() {
      const group = state.group;
      const status = $('projectDeployStatus');
      const verification = $('projectVerification');
      const diagnostics = $('projectDiagnostics');
      const diagLog = $('projectDiagLog');
      $('projectRetry').hidden = !(group && GROUP_RETRYABLE.includes(group.state));
      renderGroupCells();
      renderCheckedBy(group);
      if (!group) {
        $('projectApplication').hidden = true;
        $('projectLinkDiag').replaceChildren();
        status.hidden = true;
        verification.hidden = true;
        diagnostics.hidden = true;
        diagLog.replaceChildren();
        renderFlash();
        renderSteps();
        return;
      }
      setBadge(GROUP_BADGES[group.state] || group.state, GROUP_TONES[group.state] || 'neutral');
      const current = group.steps.find(s => s.state === 'deploying');
      const count = group.steps.length;
      const texts = {
        queued: 'Queued; the first board is about to be deployed.',
        deploying: current ? `Deploying "${current.role}" onto ${boardLabel(current.deviceId)}: ${current.stage || 'working'} (${current.percent || 0}%).` : 'Deploying.',
        verifying: 'Every board deployed; checking that the boards talk to each other.',
        succeeded: `Deployed and verified: version ${group.rev} runs on ${count} board${count === 1 ? '' : 's'}.`,
        failed: group.error || 'A board failed.',
        cancelled: 'Cancelled before every board was deployed.',
        interrupted: 'Interrupted by a backend restart; retry to resume from the board that was being deployed.',
      };
      status.hidden = false;
      status.textContent = texts[group.state] || group.stage || group.state;
      status.className = `state ${GROUP_TONES[group.state] || 'neutral'}`;
      const result = group.verification;
      // Older stored groups carry propagation at the top level; newer ones report the application apart.
      const application = result ? (result.application || (result.propagation ? {ok: result.propagation.ok || result.propagation.skipped, propagation: result.propagation, events: {skipped: true}, error: result.propagation.error} : null)) : null;
      const boards = result && result.connectivity && result.connectivity.boards ? result.connectivity.boards : null;
      const applicationNode = $('projectApplication');
      if (result) {
        const parts = [];
        if (result.connectivity && result.connectivity.error) parts.push(`Connectivity: ${result.connectivity.error}`);
        if (result.assistedPairing) parts.push('The boards were paired through the dashboard; they did not find each other on their own.');
        else if (result.connectivity && result.connectivity.ok) parts.push('The boards found each other on their own.');
        verification.hidden = parts.length === 0;
        verification.textContent = parts.join(' ');
      } else verification.hidden = true;
      if (application) {
        const parts = [];
        const propagation = application.propagation || {};
        const events = application.events || {};
        if (propagation.ok && !propagation.skipped) parts.push(`${propagation.key} travelled from ${propagation.from} to ${propagation.to} in ${propagation.ms} ms.`);
        else if (propagation.error) parts.push(`State did not propagate: ${propagation.error}`);
        if (events.ok && !events.skipped) parts.push(`Event ${events.name} reached ${events.to} from ${events.from} in ${events.ms} ms.`);
        else if (events.error) parts.push(`Event not seen: ${events.error}`);
        if (propagation.skipped && events.skipped) parts.push('Nothing to check: the boards share no state and no event.');
        applicationNode.hidden = false;
        applicationNode.textContent = `Application ${application.ok ? 'verified' : 'check failed'}: ${parts.join(' ')}`;
        applicationNode.className = `state ${application.ok ? 'success' : 'error'}`;
      } else applicationNode.hidden = true;
      const lines = [];
      for (const step of group.steps) {
        const detail = step.error || step.lastError;
        if (detail || ['failed', 'skipped', 'cancelled', 'interrupted'].includes(step.state)) {
          lines.push(`${step.role} on ${step.deviceId}: ${DEPLOY_LABELS[step.state] || step.state} after ${step.attempts || 0} attempt${step.attempts === 1 ? '' : 's'}${detail ? `: ${detail}` : ''}`);
        }
        const board = boards ? boards[step.deviceId] : null;
        if (board && board.error) lines.push(`${step.role} on ${step.deviceId}: unreachable: ${board.error}`);
      }
      if (group.error) lines.push(group.error);
      if (result && result.connectivity && result.connectivity.error) lines.push(`Connectivity: ${result.connectivity.error}`);
      if (result && result.connectivity && result.connectivity.assistError) lines.push(`Assisted pairing: ${result.connectivity.assistError}`);
      if (application && application.propagation && application.propagation.error) lines.push(`Propagation: ${application.propagation.error}`);
      if (application && application.events && application.events.error) lines.push(`Events: ${application.events.error}`);
      diagLog.replaceChildren();
      for (const line of lines) diagLog.append(el('div', '', line));
      // The link facts each board reported during verification (what connection it is on).
      const linkDiag = $('projectLinkDiag');
      linkDiag.replaceChildren();
      const linkLines = [];
      for (const step of group.steps) {
        const board = boards ? boards[step.deviceId] : null;
        if (!board || !board.link || !board.link.kind) continue;
        const facts = [`${board.link.kind} link`];
        if (board.link.ip) facts.push(`address ${board.link.ip}`);
        if (board.link.channel) facts.push(`channel ${board.link.channel}`);
        if (board.link.connections) facts.push(`${board.link.connections} connection${board.link.connections === 1 ? '' : 's'}`);
        if (board.link.mtu) facts.push(`MTU ${board.link.mtu}`);
        linkLines.push(`${step.role} (${step.deviceId}): ${facts.join(', ')}`);
      }
      for (const warning of Array.isArray(group.warnings) ? group.warnings : []) linkLines.push(`Note: ${warning}`);
      for (const line of linkLines) linkDiag.append(el('div', '', line));
      diagnostics.hidden = lines.length === 0 && linkLines.length === 0;
      renderFlash();
      renderSteps();
    }

    // ---------------------------------------------------------------- existing projects
    function describeProject(project) {
      const revisions = (project.revisions || []).length;
      const where = project.active ? `version ${project.active.rev} on the boards` : project.mixed ? 'partly deployed' : 'not deployed yet';
      return `${project.name}: ${revisions} version${revisions === 1 ? '' : 's'}, ${where}`;
    }

    function renderList() {
      const list = $('projectList');
      list.replaceChildren();
      if (!state.projects.length) return;
      list.append(el('h3', '', 'Projects'));
      for (const project of state.projects) {
        const button = el('button', `project-item${state.project && state.project.id === project.id ? ' selected' : ''}`, describeProject(project));
        button.type = 'button';
        button.addEventListener('click', () => { select(project); });
        list.append(button);
      }
    }

    async function select(project) {
      adopt(project, null, null);
      setBadge(project.active ? 'Verified' : 'Building', project.active ? 'success' : 'working');
      setStatus('', 'neutral');
      if (state.rev) startRevisionPolling();
      try {
        const response = await api(`/api/group-deployments?project=${encodeURIComponent(project.id)}`);
        if (response.ok) {
          const groups = await readJson(response);
          const latest = Array.isArray(groups) && groups.length ? groups[0] : null;
          if (latest && latest.rev === state.rev && (!latest.projectId || latest.projectId === project.id)) {
            state.group = latest;
            setStatus('', 'neutral');   // the deployment's own line says where things stand
            renderGroup();
            if (GROUP_RUNNING.includes(latest.state)) startGroupPolling();
          }
        }
      } catch (_) { /* no group to show */ }
    }

    async function refreshList() {
      try {
        const response = await api('/api/projects');
        if (!response.ok) return response.status;
        const body = await readJson(response);
        state.projects = Array.isArray(body) ? body : [];
        renderList();
        return 200;
      } catch (_) { return 0; }
    }

    // The multi-board mode exists only when the backend has the project routes: an older backend
    // answers 404, the switch disappears and the dashboard says nothing about a feature it lacks.
    async function start() {
      const status = await refreshList();
      if (status === 404) { $('modeSwitch').hidden = true; panel.hidden = true; doc.body.dataset.mode = 'single'; renderSdkTransports(); return false; }
      $('modeMulti').disabled = false;
      setMode(initialMode());
      if (status !== 200 && status !== 0) setStatus(`The project service answered HTTP ${status}.`, 'error');
      return true;
    }

    $('modeSingle').addEventListener('click', () => { setMode('single'); });
    $('modeMulti').addEventListener('click', () => { setMode('multi'); });
    $('projectGoSingle').addEventListener('click', () => { setMode('single'); });
    $('projectPlan').addEventListener('click', () => { plan(); });
    $('projectCreate').addEventListener('click', () => { create(); });
    $('projectFlash').addEventListener('click', () => { flash(); });
    $('projectRetry').addEventListener('click', () => { retry(); });
    $('projectPrompt').addEventListener('input', () => {
      if (state.manifest && $('projectPrompt').value.trim() !== state.prompt) { state.manifest = null; $('projectCreate').disabled = true; setBadge('Idle', 'neutral'); renderPreview(null); }
    });
    setBadge('Idle', 'neutral');
    setStatus('', 'neutral');
    doc.body.dataset.mode = 'single';
    renderGroup();
    renderSdkTransports();                                   // the SDK card's data columns wait for the backend
    $('projectHardwareStatus').parentElement.hidden = true;
    start().then(ok => { if (ok) { loadTransports(); loadHardwareStatus(); } });
    return {state, refresh: refreshList, select, plan, create, flash, retry, setMode};
  }

  const api = Object.freeze({mount, topologyModel, BUILD_BADGES, GROUP_BADGES, TRANSPORT_BLURBS});
  root.AtechProjects = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
