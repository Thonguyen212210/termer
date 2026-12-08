/* global Terminal, FitAddon, WebLinksAddon, api */
'use strict';


let S = null; // { state, hosts, statuses, quota, control, home }
const terms = new Map(); // paneId -> { term, fit, el, head, attached, discard }
const views = new Map(); // projectId -> { el, signature }
const started = new Set(); // projects whose panes have been mounted
const focused = new Map(); // projectId -> paneId
const zoomed = new Map(); // projectId -> paneId
const attention = new Set();
let overview = {};
let foregrounds = {}; // paneId -> foreground command in local shells

// Activity border colors: agents use their profile color (Claude orange), commands green,
// anything waiting on the user yellow.
const BUSY_COLORS = { claude: '#d97757', agy: '#4c8bf5', codex: '#10a37f', gemini: '#4c8bf5', command: '#34c759', input: '#ffcc00' };

function activity(pane) {
  const st = paneStatus(pane);
  if (st === 'input') return { kind: 'input', color: BUSY_COLORS.input };
  const fg = foregrounds[pane.id];
  if (st !== 'running' && st !== 'starting' && !fg) return null;
  if (st === 'starting') return null;
  if (pane.kind === 'agent') {
    const prof = profileOf(pane);
    const color = prof?.color || BUSY_COLORS[prof?.command] || (prof?.kind === 'claude' ? BUSY_COLORS.claude : '#d97757');
    // A non-Claude agent started by a Claude agent fades between its color and Claude's.
    const parent = pane.parentId && findPane(pane.parentId).pane;
    const parentProf = parent?.kind === 'agent' && profileOf(parent);
    const mix = prof?.kind !== 'claude' && parentProf?.kind === 'claude' ? parentProf.color || BUSY_COLORS.claude : null;
    return { kind: 'agent', color, mix };
  }
  if (fg && BUSY_COLORS[fg]) return st === 'running' ? { kind: 'agent', color: BUSY_COLORS[fg] } : null;
  return { kind: 'command', color: BUSY_COLORS.command };
}

function renderActivity(pane) {
  const el = terms.get(pane.id)?.el;
  if (!el) return;
  const a = activity(pane);
  el.classList.toggle('busy', !!a);
  el.classList.toggle('busy-input', a?.kind === 'input');
  el.classList.toggle('busy-mix', !!a?.mix);
  if (a) el.style.setProperty('--busy', a.color);
  if (a?.mix) el.style.setProperty('--busy2', a.mix);
}

const STATUS_LABEL = {
  starting: 'starting', running: 'working', idle: 'ready', input: 'needs input', exited: 'exited',
  disconnected: 'disconnected', stopped: 'stopped', done: 'done', error: 'error',
};

// Terminal.app "Basic" profile: plain background, Terminal's standard ANSI palette.
const ANSI = {
  black: '#000000', red: '#c23621', green: '#25bc24', yellow: '#adad27', blue: '#492ee1', magenta: '#d338d3', cyan: '#33bbc8', white: '#cbcccd',
  brightBlack: '#818383', brightRed: '#fc391f', brightGreen: '#31e722', brightYellow: '#eaec23', brightBlue: '#5833ff', brightMagenta: '#f935f8', brightCyan: '#14f0f0', brightWhite: '#e9ebeb',
};
const darkScheme = matchMedia('(prefers-color-scheme: dark)');
const baseTheme = () =>
  darkScheme.matches
    ? { ...ANSI, background: '#1e1e1e', foreground: '#e6e6e6', cursor: '#9a9a9a', cursorAccent: '#1e1e1e', selectionBackground: '#4a4a4a' }
    : { ...ANSI, background: '#ffffff', foreground: '#000000', cursor: '#7f7f7f', cursorAccent: '#ffffff', selectionBackground: '#b4d5fe' };
// Settings ▸ Appearance: { bg, fg, image (file URL), imageOpacity (%), blur (px) }. Unset colors
// follow the system light/dark theme. Every pane shows the whole image behind its own terminal,
// so terminals go transparent.
let look = {};
const xtermTheme = () => {
  const t = baseTheme();
  if (look.bg) t.background = t.cursorAccent = look.bg;
  if (look.fg) t.foreground = t.cursor = look.fg;
  if (look.image) t.background = 'rgba(0, 0, 0, 0)';
  return t;
};
const retheme = () => {
  for (const t of terms.values()) t.term.options.theme = xtermTheme();
};
function applyLook(a = {}) {
  look = a;
  const ws = document.getElementById('workspace');
  if (a.bg) ws.style.setProperty('--term-bg', a.bg);
  else ws.style.removeProperty('--term-bg');
  ws.style.setProperty('--bg-image', a.image ? `url("${a.image}")` : 'none');
  ws.style.setProperty('--bg-opacity', String((a.imageOpacity ?? 35) / 100));
  ws.style.setProperty('--bg-blur', `${a.blur || 0}px`);
  document.body.classList.toggle('has-bg', !!a.image);
  retheme();
}
const TERM_FONT = "'Terminal SF Mono', 'SF Mono', Menlo, monospace";
darkScheme.addEventListener('change', () => {
  retheme();
});

// ---- tiny DOM helper --------------------------------------------------------------------

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

const $ = (sel) => document.querySelector(sel);
const project = () => S.state.projects.find((p) => p.id === S.state.activeProject) || S.state.projects[0];
const findPane = (id) => {
  for (const p of S.state.projects) {
    const pane = p.panes.find((x) => x.id === id);
    if (pane) return { project: p, pane };
  }
  return {};
};
const profileOf = (pane) => S.state.profiles.find((p) => p.id === pane.profileId);
// Where new panes on a host start: its default folder from Settings ▸ Hosts, else home.
const hostDir = (alias) => S.hosts.find((x) => x.alias === alias)?.dir || '~';
const hostLabel = (alias) => (alias ? S.hosts.find((x) => x.alias === alias)?.label || alias : 'local');

function fmtDur(ms) {
  if (ms <= 0) return 'now';
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const hrs = Math.floor(m / 60);
  if (hrs < 48) return `${hrs}h${String(m % 60).padStart(2, '0')}`;
  return `${Math.round(hrs / 24)}d`;
}
const ago = (t) => (t ? (Date.now() - t < 60000 ? 'just now' : `${fmtDur(Date.now() - t)} ago`) : '');

function paneStatus(pane) {
  const base = S.statuses[pane.id]?.status || (terms.get(pane.id)?.attached ? 'starting' : 'stopped');
  if (base === 'input') return 'input';
  if (base === 'idle' && pane.report && ['done', 'error'].includes(pane.report.status)) return pane.report.status;
  return base;
}

// ---- terminals --------------------------------------------------------------------------

function ensureTerm(pane) {
  if (terms.has(pane.id)) return terms.get(pane.id);
  const termEl = h('div', { class: 'term' });
  const head = h('div', { class: 'pane-head' });
  const el = h('div', { class: 'pane', 'data-id': pane.id }, head, termEl);
  const term = new Terminal({
    fontFamily: TERM_FONT,
    fontSize: S.state.settings.fontSize || 11,
    lineHeight: 1.0,
    theme: xtermTheme(),
    scrollback: 20000,
    macOptionIsMeta: true,
    macOptionClickForcesSelection: true,
    allowProposedApi: true,
    allowTransparency: true,
    cursorBlink: false,
    cursorStyle: 'block',
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon.WebLinksAddon((_e, url) => api.openExternal(url)));
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || !e.metaKey) return true;
    if (e.key === 'c' && term.hasSelection()) {
      api.copy(term.getSelection());
      return false;
    }
    if (e.key === 'k') {
      term.clear();
      return false;
    }
    return true;
  });
  // Replies xterm generates while replaying old output (e.g. to tmux's "\e[c") must not reach the shell.
  term.onData((d) => {
    if (entry.replaying) return;
    entry.leds.tx += d.length;
    api.write(pane.id, d);
  });
  // OSC 52 clipboard writes (tmux, remote Claude Code copy-on-select). Reads ("?") are never answered.
  term.parser.registerOscHandler(52, (data) => {
    const b64 = data.slice(data.indexOf(';') + 1);
    if (entry.replaying || !b64 || b64 === '?' || b64.length > 4_000_000) return true;
    try {
      api.copy(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
    } catch {}
    return true;
  });
  term.onResize(({ cols, rows }) => api.resize(pane.id, cols, rows));
  el.addEventListener('mousedown', () => focusPane(pane.id, false));
  wireDrag(pane.id, el, head);
  wireFileDrop(pane.id, el);
  const entry = { term, fit, el, head, termEl, attached: false, opened: false, discard: true, replaying: false, leds: makeLeds() };
  terms.set(pane.id, entry);
  new ResizeObserver(() => scheduleFit(pane.id)).observe(termEl);
  return entry;
}

const fitQueue = new Set();
function scheduleFit(id) {
  fitQueue.add(id);
  requestAnimationFrame(() => {
    for (const pid of fitQueue) {
      const t = terms.get(pid);
      if (t && t.opened && t.termEl.offsetWidth > 20 && t.termEl.offsetHeight > 20) {
        try {
          t.fit.fit();
        } catch {}
      }
    }
    fitQueue.clear();
  });
}

async function attach(pane) {
  const t = ensureTerm(pane);
  if (!t.opened && t.termEl.isConnected) {
    t.term.open(t.termEl);
    t.opened = true;
    scheduleFit(pane.id);
  }
  if (t.attached || !t.opened) return;
  t.attached = true;
  const snap = await api.attach(pane.id);
  if (snap?.buffer) {
    t.replaying = true;
    t.term.write(snap.buffer, () => (t.replaying = false));
  }
  t.discard = false; // live data queues behind the replay in xterm's write buffer
  try {
    t.fit.fit();
  } catch {}
  api.resize(pane.id, t.term.cols, t.term.rows);
}

function disposeTerm(id) {
  const t = terms.get(id);
  if (!t) return;
  t.term.dispose();
  t.el.remove();
  terms.delete(id);
}

// ---- workspace layout ---------------------------------------------------------------------

// Keeps the project's split tree in sync with its panes: drops closed panes and places new
// ones (explicit `place`, next to sibling subagents, or beside the focused pane).
function reconcileTree(p) {
  const ids = p.panes.map((x) => x.id);
  let tree = p.layout?.tree;
  let changed = false;
  if (!tree) {
    tree = Layout.preset('focus', p.panes);
    changed = true;
  }
  for (const id of Layout.leaves(tree)) {
    if (!ids.includes(id)) {
      tree = Layout.remove(tree, id);
      changed = true;
    }
  }
  for (const pane of p.panes) {
    const present = Layout.leaves(tree);
    if (present.includes(pane.id)) continue;
    let target = pane.place?.target;
    let side = pane.place?.side;
    if (!present.includes(target)) {
      const siblings = pane.parentId ? p.panes.filter((x) => x.parentId === pane.parentId && present.includes(x.id)).map((x) => x.id) : [];
      if (siblings.length) target = largest(siblings);
      else if (pane.parentId && present.includes(pane.parentId)) [target, side] = [pane.parentId, 'right'];
      else target = present.includes(focused.get(p.id)) ? focused.get(p.id) : largest(present);
    }
    tree = Layout.insert(tree, target, pane.id, side || autoSide(target));
    changed = true;
  }
  if (changed) {
    p.layout = { ...p.layout, tree };
    saveLayout(p);
  }
  return tree;
}

function largest(ids) {
  let best = ids[ids.length - 1];
  let area = -1;
  for (const id of ids) {
    const el = terms.get(id)?.el;
    const a = el ? el.offsetWidth * el.offsetHeight : 0;
    if (a > area) [best, area] = [id, a];
  }
  return best;
}

// Split along the longer side (terminal cells are ~2x taller than wide).
function autoSide(id) {
  const el = terms.get(id)?.el;
  return !el || el.offsetWidth > el.offsetHeight * 1.3 ? 'right' : 'bottom';
}

const saveTimers = new Map();
function saveLayout(p) {
  clearTimeout(saveTimers.get(p.id));
  saveTimers.set(p.id, setTimeout(() => api.op('updateProject', p.id, { layout: p.layout }), 200));
}

function setTree(p, tree) {
  p.layout = { ...p.layout, tree };
  saveLayout(p);
  renderWorkspace();
}

function layoutProject(p) {
  let view = views.get(p.id);
  if (!view) {
    view = { el: h('div', { class: 'project-view', 'data-project': p.id }), signature: '' };
    views.set(p.id, view);
    $('#workspace').append(view.el);
  }
  view.el.classList.toggle('active', p.id === project().id);
  if (!started.has(p.id)) return;

  for (const x of p.panes) ensureTerm(x);
  const tree = p.panes.length ? reconcileTree(p) : null;
  const z = zoomed.get(p.id);
  const signature = JSON.stringify([tree, z]);
  if (signature === view.signature) return;
  view.signature = signature;

  view.el.classList.toggle('empty-view', !tree);
  if (!tree) {
    view.el.replaceChildren(welcome(p));
    return;
  }
  const root = buildNode(tree, p);
  root.style.flex = '1 1 0px';
  view.el.replaceChildren(root);
  for (const x of p.panes) terms.get(x.id).el.classList.toggle('zoomed', x.id === z);
  for (const x of p.panes) attach(x);
  for (const x of p.panes) scheduleFit(x.id);
}

function buildNode(node, p) {
  if (Layout.isLeaf(node)) return terms.get(node.pane).el;
  const el = h('div', { class: `split ${node.dir}` });
  node.children.forEach((child, i) => {
    const c = buildNode(child, p);
    c.style.flex = `${node.sizes[i]} 1 0px`;
    el.append(c);
    if (i < node.children.length - 1) {
      const gutter = h('div', { class: `gutter ${node.dir}` });
      gutter.addEventListener('mousedown', (e) => dragGutter(e, p, node, i, el));
      gutter.addEventListener('dblclick', () => {
        const even = (node.sizes[i] + node.sizes[i + 1]) / 2;
        node.sizes[i] = node.sizes[i + 1] = even;
        setTree(p, p.layout.tree);
      });
      el.append(gutter);
    }
  });
  return el;
}

function dragGutter(e, p, node, i, container) {
  e.preventDefault();
  const horizontal = node.dir === 'row';
  const rect = container.getBoundingClientRect();
  const total = horizontal ? rect.width : rect.height;
  const start = horizontal ? e.clientX : e.clientY;
  const [a, b] = [node.sizes[i], node.sizes[i + 1]];
  const kids = [...container.children].filter((c) => !c.classList.contains('gutter'));
  const min = Math.min(0.05, (a + b) / 3);
  e.target.classList.add('dragging');
  document.body.classList.add(horizontal ? 'resizing-col' : 'resizing-row');
  const move = (ev) => {
    const d = ((horizontal ? ev.clientX : ev.clientY) - start) / total;
    node.sizes[i] = Math.max(min, Math.min(a + b - min, a + d));
    node.sizes[i + 1] = a + b - node.sizes[i];
    kids[i].style.flex = `${node.sizes[i]} 1 0px`;
    kids[i + 1].style.flex = `${node.sizes[i + 1]} 1 0px`;
  };
  const up = () => {
    e.target.classList.remove('dragging');
    document.body.classList.remove('resizing-col', 'resizing-row');
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    setTree(p, p.layout.tree);
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

// Drag a pane by its header onto another pane: edges dock beside it, the center swaps them.
function dropZone(el, e) {
  const r = el.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width;
  const y = (e.clientY - r.top) / r.height;
  if (x > 0.3 && x < 0.7 && y > 0.3 && y < 0.7) return 'center';
  return [['left', x], ['right', 1 - x], ['top', y], ['bottom', 1 - y]].sort((m, n) => m[1] - n[1])[0][0];
}

function wireDrag(paneId, el, head) {
  head.draggable = true;
  head.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('application/x-agentterm-pane', paneId);
    e.dataTransfer.effectAllowed = 'move';
    document.body.classList.add('dragging-pane');
  });
  head.addEventListener('dragend', () => {
    document.body.classList.remove('dragging-pane');
    document.querySelectorAll('.drop-zone[data-zone]').forEach((z) => z.removeAttribute('data-zone'));
  });
  const zone = h('div', { class: 'drop-zone' });
  el.append(zone);
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.dataset.zone = dropZone(el, e);
  });
  zone.addEventListener('dragleave', () => zone.removeAttribute('data-zone'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    const side = zone.dataset.zone;
    zone.removeAttribute('data-zone');
    document.body.classList.remove('dragging-pane');
    const src = e.dataTransfer.getData('application/x-agentterm-pane');
    const { project: p } = findPane(paneId);
    if (!src || src === paneId || !p || !Layout.leaves(p.layout?.tree).includes(src)) return;
    const tree = side === 'center' ? Layout.swap(p.layout.tree, src, paneId) : Layout.insert(Layout.remove(p.layout.tree, src), paneId, src, side);
    setTree(p, tree);
    focusPane(src, true);
  });
}

// Dropping files on a pane types their paths, shell-escaped, like Terminal.app.
const shellEscape = (p) => p.replace(/[^\p{L}\p{N}_\-.,:/@%+=~]/gu, '\\$&');
// Port lights next to each pane's name, like a switch port in a rack: LNK is the connection
// (green up, amber blinking while it comes up, red when ssh dropped), RX flickers with output
// from the pane, TX with input to it (your keys, pasted paths, `agt send` from another agent).
function makeLeds() {
  const lnk = h('i', { class: 'led lnk' });
  const rx = h('i', { class: 'led rx' });
  const tx = h('i', { class: 'led tx' });
  const el = h('span', { class: 'leds', title: 'LNK connection · RX output · TX input' }, lnk, rx, tx);
  return { el, lnk, rxEl: rx, txEl: tx, rx: 0, tx: 0 };
}

const calmLeds = matchMedia('(prefers-reduced-motion: reduce)');
// Light traffic blinks once per tick, heavy traffic stays mostly lit with random flicker.
function flicker(el, bytes) {
  const on = bytes > 0 && (calmLeds.matches || !el.classList.contains('on') || Math.random() < 0.35 + bytes / 3000);
  el.classList.toggle('on', on);
}
setInterval(() => {
  if (document.hidden) return;
  for (const t of terms.values()) {
    flicker(t.leds.rxEl, t.leds.rx);
    flicker(t.leds.txEl, t.leds.tx);
    t.leds.rx = t.leds.tx = 0;
  }
}, 70);

const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
function wireFileDrop(paneId, el) {
  el.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    el.classList.add('file-over');
  });
  el.addEventListener('dragleave', (e) => !el.contains(e.relatedTarget) && el.classList.remove('file-over'));
  el.addEventListener('drop', (e) => {
    el.classList.remove('file-over');
    if (!hasFiles(e)) return;
    e.preventDefault();
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    const t = terms.get(paneId);
    if (!paths.length || !t) return;
    t.term.paste(paths.map(shellEscape).join(' ') + ' ');
    focusPane(paneId, true);
  });
}
// Files dropped anywhere else must not make the window navigate to them.
for (const type of ['dragover', 'drop']) document.addEventListener(type, (e) => hasFiles(e) && e.preventDefault());

function applyPreset(name) {
  const p = project();
  zoomed.set(p.id, null);
  setTree(p, Layout.preset(name, p.panes));
}

function welcome(p) {
  return h('div', { class: 'welcome' },
    h('h2', {}, p.name),
    h('div', {}, `${hostLabel(p.hostId)} · ${p.cwd}`),
    h('div', {}, 'Open a main agent, then let it spawn subagents with ', h('code', {}, 'agt spawn'), ' — each one gets its own pane.'),
    h('div', { class: 'actions' },
      h('button', { class: 'btn primary', onclick: () => openPaneModal({ kind: 'agent', role: 'main' }) }, 'Start main agent'),
      h('button', { class: 'btn', onclick: () => openPaneModal({ kind: 'shell' }) }, 'Open shell')));
}

function renderPaneHead(pane, p) {
  const t = terms.get(pane.id);
  if (!t) return;
  const st = paneStatus(pane);
  const sess = S.quota.sessions[pane.id];
  const meta = [hostLabel(pane.hostId)];
  if (pane.kind === 'agent') meta.unshift(profileOf(pane)?.name || pane.profileId);
  if (sess?.ctxPct != null) meta.push(`ctx ${Math.round(sess.ctxPct)}%`);
  if (sess?.costUsd != null) meta.push(`$${Number(sess.costUsd).toFixed(2)}`);
  const alive = S.statuses[pane.id]?.alive;
  const title = h('span', { class: 'title', title: 'Double-click to rename' }, pane.title);
  title.addEventListener('dblclick', () => renameInline(title, pane));
  t.head.replaceChildren(...[
    h('span', { class: `dot ${st}` }),
    title,
    t.leds.el,
    pane.role === 'main' ? h('span', { class: 'role', title: 'Main agent' }, '★') : null,
    pane.nightmode ? h('span', { class: 'night-tag', title: 'Night mode: deciding reversible things on its own' }, '☾ night') : null,
    h('span', { class: `st ${st}` }, STATUS_LABEL[st] || st),
    h('span', { class: 'meta' }, meta.join(' · ')),
    pane.report?.note ? h('span', { class: 'report', title: pane.report.note }, `${pane.report.status}: ${pane.report.note}`) : h('span', { class: 'spacer' }),
    h('span', { class: 'acts' },
      h('button', { class: `opt night-btn${pane.nightmode ? ' on' : ''}`, title: pane.nightmode ? 'Night mode on: click to turn off' : 'Night mode: let the agent decide reversible things on its own',
        onclick: () => api.op('setNightmode', pane.id, !pane.nightmode) }, '☾'),
      h('button', { class: 'opt', title: 'Split right (⌘D)', onclick: () => splitPane(pane.id, 'right') }, '◫'),
      h('button', { class: 'opt', title: 'Split down (⇧⌘D)', onclick: () => splitPane(pane.id, 'bottom') }, '⊟'),
      h('button', { class: 'opt', title: 'Zoom (⌘↩)', onclick: () => toggleZoom(pane.id) }, zoomed.get(p.id) === pane.id ? '⤡' : '⤢'),
      h('button', { title: 'More', onclick: (e) => paneMenu(e, pane, alive) }, '⋯'),
      h('button', { title: 'Close (⌘W)', onclick: () => closePane(pane.id) }, '✕')),
  ].filter(Boolean));
  t.el.classList.toggle('attention', attention.has(pane.id));
  t.el.classList.toggle('focused', focused.get(p.id) === pane.id);
  t.el.classList.toggle('night', !!pane.nightmode);
  const base = S.statuses[pane.id]?.status;
  t.leds.lnk.className = `led lnk ${!alive ? (base === 'disconnected' ? 'down' : '') : base === 'starting' ? 'wait' : 'up'}`;
  renderActivity(pane);
}

function renameInline(el, pane) {
  el.contentEditable = 'true';
  el.focus();
  document.getSelection().selectAllChildren(el);
  const done = (save) => {
    el.contentEditable = 'false';
    const v = el.textContent.trim();
    if (save && v && v !== pane.title) api.op('updatePane', pane.id, { title: v });
    else el.textContent = pane.title;
  };
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); done(true); }
    if (e.key === 'Escape') done(false);
  });
  el.addEventListener('blur', () => done(true), { once: true });
}

function renderWorkspace() {
  const p = project();
  started.add(p.id);
  for (const proj of S.state.projects) layoutProject(proj);
  for (const [id, view] of views) {
    if (!S.state.projects.some((x) => x.id === id)) {
      view.el.remove();
      views.delete(id);
    }
  }
  const alive = new Set(S.state.projects.flatMap((x) => x.panes.map((y) => y.id)));
  for (const id of [...terms.keys()]) if (!alive.has(id)) disposeTerm(id);
  for (const proj of S.state.projects) for (const pane of proj.panes) renderPaneHead(pane, proj);
  if (!focused.get(p.id) && p.panes.length) focusPane((p.panes.find((x) => x.role === 'main') || p.panes[0]).id, true);
}

// ---- sidebar ------------------------------------------------------------------------------

function renderTabs() {
  const tabs = S.state.projects.map((p) => {
    const alert = p.panes.some((x) => paneStatus(x) === 'input' || attention.has(x.id));
    return h('div', { class: `tab ${p.id === project().id ? 'active' : ''}`, onclick: () => switchProject(p.id), oncontextmenu: (e) => projectMenu(e, p) },
      alert ? h('span', { class: 'alert' }) : null,
      p.panes.some((x) => x.nightmode) ? h('span', { class: 'night-tag', title: 'Night mode running' }, '☾') : null,
      h('span', {}, p.name),
      p.hostId ? h('span', { class: 'host' }, hostLabel(p.hostId)) : null);
  });
  $('#tabs').replaceChildren(...tabs);
}

function renderProjects() {
  $('#project-list').replaceChildren(...S.state.projects.map((p) => {
    const agents = p.panes.filter((x) => x.kind === 'agent');
    const busy = agents.filter((x) => paneStatus(x) === 'running').length;
    return h('li', { class: p.id === project().id ? 'active' : '', onclick: () => switchProject(p.id), oncontextmenu: (e) => projectMenu(e, p) },
      h('span', { class: 'name' }, p.name),
      h('span', { class: 'sub' }, `${hostLabel(p.hostId)}${agents.length ? ` · ${busy}/${agents.length}` : ''}`),
      p.sync ? h('button', { class: 'icon sync-quick', title: `Push ${p.sync.localDir} → ${p.sync.hostId}:${p.sync.remoteDir}`, onclick: (e) => { e.stopPropagation(); syncModal(p, 'push'); } }, '↑') : null,
      p.sync ? h('button', { class: 'icon sync-quick', title: `Pull ${p.sync.hostId}:${p.sync.remoteDir} → ${p.sync.localDir}`, onclick: (e) => { e.stopPropagation(); syncModal(p, 'pull'); } }, '↓') : null,
      h('button', { class: `icon sync ${p.sync ? 'set' : ''} ${S.syncing?.includes(p.id) ? 'running' : ''} ${liveState(p)?.cls || ''}`, title: p.sync ? `Sync folders · ${liveState(p) ? `live: ${liveState(p).label}` : syncSummary(p.sync.last)}` : 'Sync a folder between this Mac and a host…',
        onclick: (e) => { e.stopPropagation(); syncModal(p); } }, '⇅'),
      h('button', { class: 'icon more', onclick: (e) => { e.stopPropagation(); projectMenu(e, p); } }, '⋯'));
  }));
}

function renderAgents() {
  const items = [];
  let running = 0;
  let input = 0;
  for (const p of S.state.projects) {
    const agents = p.panes.filter((x) => x.kind === 'agent');
    if (!agents.length) continue;
    items.push(h('li', { class: 'group' }, p.name));
    for (const pane of agents) {
      const st = paneStatus(pane);
      if (st === 'running') running++;
      if (st === 'input') input++;
      const last = (overview[pane.id] || '').split('\n').pop();
      items.push(h('li', { class: focused.get(p.id) === pane.id && p.id === project().id ? 'active' : '', onclick: () => focusPane(pane.id, true) },
        h('div', { class: 'row' }, h('span', { class: `dot ${st}` }), h('span', { class: 'name' }, pane.role === 'main' ? `★ ${pane.title}` : pane.title), h('span', { class: 'sub' }, STATUS_LABEL[st])),
        pane.report?.note ? h('div', { class: 'note' }, pane.report.note) : null,
        last ? h('div', { class: 'line' }, last) : null));
    }
  }
  if (!items.length) items.push(h('li', { class: 'empty' }, 'No agents yet. ⇧⌘T to start one.'));
  $('#agent-list').replaceChildren(...items);
  $('#agent-counts').textContent = running || input ? `${running} working${input ? ` · ${input} waiting` : ''}` : '';
}

function renderHosts() {
  const items = S.hosts.map((host) => h('li', { onclick: () => openPaneModal({ kind: 'shell', hostId: host.alias }), oncontextmenu: (e) => hostMenu(e, host), title: [[host.user, host.hostname].filter(Boolean).join('@') || host.alias, host.notes].filter(Boolean).join('\n') },
    h('span', { class: 'name' }, host.label || host.alias),
    host.tmux ? h('span', { class: 'badge' }, 'tmux') : null,
    h('span', { class: `badge ${host.helpers ? 'ok' : ''}`, title: host.helpers ? 'Helpers installed: quota + agt spawn work here' : 'Helpers not installed' }, host.helpers ? '✓ agt' : 'no agt'),
    h('button', { class: 'icon more', onclick: (e) => { e.stopPropagation(); hostMenu(e, host); } }, '⋯')));
  if (!items.length) items.push(h('li', { class: 'empty' }, 'No hosts in ~/.ssh/config. Click + to add one.'));
  $('#host-list').replaceChildren(...items);
}

function renderQuota() {
  const now = Date.now();
  const quotas = [...S.quota.quotas].sort((a, b) => (a.source === 'local' ? -1 : 0) - (b.source === 'local' ? -1 : 0) || a.label.localeCompare(b.label));
  const cards = quotas.map((q) => h('div', { class: 'quota-card' },
    h('div', { class: 'head' }, h('b', {}, q.label), h('span', { class: 'sub' }, `${q.source === 'local' ? '' : q.source + ' · '}${ago(q.updatedAt)}`)),
    q.windows.length
      ? q.windows.map((w) => {
          const pct = Math.max(0, Math.min(100, w.pct || 0));
          const reset = w.resetsAt ? (w.resetsAt > now ? `resets in ${fmtDur(w.resetsAt - now)}` : 'window reset') : '';
          return h('div', { class: 'qrow' },
            h('span', { class: 'lbl' }, w.name),
            h('div', { class: 'bar' }, h('i', { class: pct >= 80 ? 'hot' : pct >= 50 ? 'warn' : '', style: { width: `${pct}%` } })),
            h('span', { class: 'pct' }, `${Math.round(pct)}%`),
            reset ? h('span', { class: 'reset' }, reset) : null);
        })
      : h('div', { class: 'empty' }, 'No rate-limit data in this snapshot yet.')));
  // Every Claude account gets a card, even before it has reported anything.
  for (const acct of S.accounts || []) {
    const has = quotas.some((q) => q.key === acct.key);
    const track = h('button', {
      class: 'link',
      title: acct.tracked ? `Stop recording quota from Claude sessions outside Termer (restores ${acct.dir}/settings.json statusLine)` : `Record quota from every Claude session in ${acct.dir}, not only Termer panes. Your statusline keeps working.`,
      onclick: () => api.op('trackAccount', acct.dir, !acct.tracked),
    }, acct.tracked ? 'tracking everywhere' : 'track everywhere');
    const idx = quotas.findIndex((q) => q.key === acct.key && q.source === 'local');
    if (has && idx >= 0) cards[idx].querySelector('.head').after(h('div', { class: 'acct-line' }, track));
    else if (!has) {
      cards.push(h('div', { class: 'quota-card' },
        h('div', { class: 'head' }, h('b', {}, acct.label), h('span', { class: 'sub' }, 'no data yet')),
        h('div', { class: 'empty' }, acct.tracked ? 'Appears after the next Claude reply in this account.' : `Appears after a ${acct.profileName} pane here answers once — or track it everywhere.`),
        h('div', { class: 'acct-line' }, track)));
    }
  }
  if (!cards.length) cards.push(h('div', { class: 'empty' }, 'Quota shows up after an agent in Termer answers once (Claude), or when an agent reports it with `agt quota`.'));
  $('#quota-list').replaceChildren(...cards);
}

function renderSidebar() {
  renderProjects();
  renderAgents();
  renderHosts();
  renderQuota();
}

function render() {
  renderTabs();
  renderWorkspace();
  renderSidebar();
}

// ---- actions ----------------------------------------------------------------------------

function switchProject(id) {
  if (id === S.state.activeProject) return;
  S.state.activeProject = id;
  api.op('setActive', id);
  render();
  const pid = focused.get(id);
  if (pid) terms.get(pid)?.term.focus();
}

function focusPane(id, switchTo) {
  const { project: p } = findPane(id);
  if (!p) return;
  if (switchTo && p.id !== S.state.activeProject) switchProject(p.id);
  const prev = focused.get(p.id);
  focused.set(p.id, id);
  attention.delete(id);
  if (prev && prev !== id) terms.get(prev)?.el.classList.remove('focused');
  const t = terms.get(id);
  t?.el.classList.add('focused');
  t?.el.classList.remove('attention');
  if (switchTo) t?.term.focus();
  renderTabs();
  renderAgents();
}

// New shell next to a pane, on the same host and directory (⌘D / ⇧⌘D).
function splitPane(id, side) {
  const { pane, project: p } = findPane(id);
  if (!pane) return;
  api.op('createPane', p.id, { kind: 'shell', hostId: pane.hostId, cwd: pane.cwd, place: { target: id, side } })
    .then((np) => setTimeout(() => focusPane(np.id, true), 50));
}

function paneMenu(e, pane, alive) {
  popup(e, [
    { label: 'Split right with shell', run: () => splitPane(pane.id, 'right') },
    { label: 'Split down with shell', run: () => splitPane(pane.id, 'bottom') },
    { label: 'Split right with agent…', run: () => openPaneModal({ kind: 'agent', place: { target: pane.id, side: 'right' } }) },
    { label: 'Split down with agent…', run: () => openPaneModal({ kind: 'agent', place: { target: pane.id, side: 'bottom' } }) },
    '-',
    { label: pane.role === 'main' ? 'Mark as subagent' : 'Mark as main agent', run: () => api.op('updatePane', pane.id, { role: pane.role === 'main' ? 'sub' : 'main' }) },
    { label: 'Rename…', run: () => formModal('Rename pane', [{ name: 'title', label: 'Title', value: pane.title }], (v) => v.title && api.op('updatePane', pane.id, { title: v.title })) },
    { label: alive ? 'Restart' : 'Start', run: () => api.restart(pane.id) },
    ...(pane.report ? [{ label: 'Clear report', run: () => api.op('updatePane', pane.id, { report: null }) }] : []),
    { label: pane.nightmode ? 'Night mode off' : 'Night mode on (☾)', run: () => api.op('setNightmode', pane.id, !pane.nightmode) },
    { label: 'Night log…', run: () => nightLogModal(findPane(pane.id).project) },
    '-',
    { label: 'Close', danger: true, run: () => closePane(pane.id) },
  ]);
}

function layoutMenu(e) {
  popup(e, [
    { label: 'Focus — main left, subagents right', run: () => applyPreset('focus') },
    { label: 'Grid', run: () => applyPreset('grid') },
    { label: 'Columns', run: () => applyPreset('columns') },
    { label: 'Rows', run: () => applyPreset('rows') },
  ]);
}

function toggleZoom(id) {
  const { project: p } = findPane(id);
  if (!p) return;
  zoomed.set(p.id, zoomed.get(p.id) === id ? null : id);
  render();
  terms.get(id)?.term.focus();
}

function cyclePane(dir) {
  const p = project();
  if (!p.panes.length) return;
  const i = p.panes.findIndex((x) => x.id === focused.get(p.id));
  const next = p.panes[(i + dir + p.panes.length) % p.panes.length];
  if (zoomed.get(p.id)) zoomed.set(p.id, next.id);
  focusPane(next.id, true);
  render();
}

function cycleProject(dir) {
  const list = S.state.projects;
  const i = list.findIndex((x) => x.id === project().id);
  switchProject(list[(i + dir + list.length) % list.length].id);
}

function closePane(id) {
  const { pane } = findPane(id);
  if (!pane) return;
  const doClose = () => api.op('closePane', id);
  if (S.statuses[id]?.alive && pane.kind === 'agent') {
    confirmModal(`Close ${pane.title}?`, 'The agent process will be stopped' + (pane.hostId ? ' (and its remote tmux session killed).' : '.'), 'Close', doClose);
  } else doClose();
}

function toast(text, paneId) {
  const el = h('div', { class: 'toast', onclick: () => { focusPane(paneId, true); el.remove(); } }, text);
  $('#toast-root').append(el);
  setTimeout(() => el.remove(), 6000);
}

// ---- popups & modals ----------------------------------------------------------------------

function popup(e, items) {
  e.preventDefault();
  const root = $('#popup-root');
  const close = () => root.replaceChildren();
  const menu = h('div', { class: 'popup', style: { left: `${Math.min(e.clientX, innerWidth - 210)}px`, top: `${Math.min(e.clientY, innerHeight - items.length * 32 - 10)}px` } },
    items.map((it) => (it === '-' ? h('hr') : h('button', { class: it.danger ? 'danger' : '', onclick: () => { close(); it.run(); } }, it.label))));
  root.replaceChildren(menu);
  setTimeout(() => window.addEventListener('mousedown', (ev) => !menu.contains(ev.target) && close(), { once: true }), 0);
}

function projectMenu(e, p) {
  popup(e, [
    { label: 'Rename…', run: () => formModal('Rename project', [{ name: 'name', label: 'Name', value: p.name }], (v) => api.op('updateProject', p.id, { name: v.name })) },
    { label: 'Change host / directory…', run: () => projectModal(p) },
    { label: 'Night log…', run: () => nightLogModal(p) },
    { label: 'Sync folders…', run: () => syncModal(p) },
    '-',
    { label: 'Delete project', danger: true, run: () => confirmModal(`Delete ${p.name}?`, 'All its panes will be closed.', 'Delete', () => api.op('deleteProject', p.id)) },
  ]);
}

function hostMenu(e, host) {
  popup(e, [
    { label: 'Open shell here', run: () => openPaneModal({ kind: 'shell', hostId: host.alias }) },
    { label: 'Open agent here…', run: () => openPaneModal({ kind: 'agent', hostId: host.alias }) },
    { label: 'New project on this host…', run: () => projectModal(null, host.alias) },
    '-',
    { label: 'Edit host…', run: () => settingsModal({ tab: 'hosts', host: host.alias }) },
    { label: host.tmux ? 'Disable tmux persistence' : 'Enable tmux persistence', run: () => api.op('setHost', host.alias, { tmux: !host.tmux }) },
    { label: host.helpers ? 'Reinstall helpers (quota + agt)' : 'Install helpers (quota + agt)', run: () => installHelpers(host.alias) },
    ...(host.custom ? ['-', { label: 'Remove host', danger: true, run: () => api.op('removeHost', host.alias) }] : []),
  ]);
}

async function nightLogModal(p) {
  const text = await api.op('readNightLog', p.id);
  const approvals = text.split('\n').filter((l) => l.includes('NEEDS APPROVAL'));
  modal(
    h('h2', {}, `Night log · ${p.name}`),
    approvals.length ? h('div', { class: 'field' }, h('label', {}, `Waiting for your approval (${approvals.length})`), h('pre', {}, approvals.join('\n'))) : null,
    h('div', { class: 'field' }, h('label', {}, 'All decisions'), h('pre', {}, text || 'Nothing logged yet. Agents in night mode write here with `agt log`.')),
    h('div', { class: 'buttons' }, h('button', { class: 'btn primary', onclick: closeModal }, 'Close')));
}

// ---- folder sync (rsync between a folder on this Mac and one on a host) --------------------

let syncView = null; // { projectId, append(item) } while a sync modal is open
let liveView = null; // { projectId, refresh() } while a sync modal is open

function syncSummary(last) {
  if (!last) return 'Never synced.';
  const what = last.direction === 'push' ? 'Pushed' : 'Pulled';
  if (!last.ok) return `${what} ${ago(last.at)}: failed · ${last.error}`;
  return `${what} ${ago(last.at)} · ${last.files} file(s)${last.deletes ? `, ${last.deletes} deleted` : ''}`;
}

// Live sync state of a project for display: { label, cls }, or null when it is off.
function liveState(p) {
  if (!p.sync?.live) return null;
  const st = S.livesync?.[p.id];
  if (!st) return { label: 'starting…', cls: 'live busy' };
  if (st.paused) return { label: 'paused', cls: 'live off' };
  if (st.error) return { label: `error · ${st.error}`, cls: 'live bad' };
  if (st.conflicts.length) return { label: `${st.conflicts.length} conflict(s)`, cls: 'live bad' };
  if (!st.connected) return { label: 'connecting…', cls: 'live busy' };
  if (st.status === 'watching') return { label: 'in sync', cls: 'live' };
  return { label: 'syncing…', cls: 'live busy' };
}

function syncDefaults(p) {
  const base = (p.cwd || '').split('/').filter(Boolean).pop() || p.name;
  return {
    localDir: p.hostId ? '' : p.cwd,
    hostId: p.hostId || S.hosts[0]?.alias || '',
    remoteDir: p.hostId ? p.cwd : `~/${base}`,
    excludes: S.syncExcludes || [],
    update: true,
    mirror: false,
  };
}

// start: 'push' | 'pull' runs right away (the ↑ ↓ buttons in the sidebar).
function syncModal(p, start) {
  const cfg = { ...syncDefaults(p), ...(p.sync || {}) };
  const log = h('pre', { class: 'sync-log' }, syncSummary(p.sync?.last));
  const buttons = h('div', { class: 'buttons' });
  const box = modal(
    h('h2', {}, `Sync · ${p.name}`),
    field({ name: 'localDir', label: 'Folder on this Mac', value: cfg.localDir, placeholder: '~/Code/myapp' }),
    field({ name: 'hostId', label: 'Host', type: 'select', value: cfg.hostId, options: S.hosts.map((x) => [x.alias, x.label || x.alias]) }),
    field({ name: 'remoteDir', label: 'Folder on the host', value: cfg.remoteDir, placeholder: '~/myapp' }),
    field({ name: 'excludes', label: 'Skip (one pattern per line)', type: 'textarea', value: cfg.excludes.join('\n') }),
    field({ name: 'update', label: 'Never overwrite a file that is newer on the other side', type: 'check', value: cfg.update }),
    field({ name: 'mirror', label: 'Mirror: also delete files that are missing on the source (asks first)', type: 'check', value: cfg.mirror }),
    log,
    buttons);
  const liveBox = h('div', { class: 'field live-box' });
  box.querySelector('h2').after(liveBox);
  const localInput = box.querySelector('[name=localDir]');
  const row = h('div', { class: 'row' });
  localInput.replaceWith(row);
  row.append(localInput, h('button', { class: 'btn', onclick: async () => {
    const dir = await api.pickFolder(localInput.value.replace(/^~(?=\/|$)/, S.home) || S.home);
    if (dir) localInput.value = dir;
  } }, 'Choose…'));

  const read = () => {
    const v = readForm(box);
    const next = {
      localDir: v.localDir.trim(), hostId: v.hostId, remoteDir: v.remoteDir.trim(),
      excludes: v.excludes.split('\n').map((x) => x.trim()).filter(Boolean), update: v.update, mirror: v.mirror,
    };
    const last = S.state.projects.find((x) => x.id === p.id)?.sync?.last;
    api.op('updateProject', p.id, { sync: { ...next, ...(last ? { last } : {}) } });
    return next;
  };
  const route = (v, dir) => (dir === 'push' ? `${v.localDir}  →  ${v.hostId}:${v.remoteDir}` : `${v.hostId}:${v.remoteDir}  →  ${v.localDir}`);
  const idle = () => buttons.replaceChildren(
    h('button', { class: 'btn', onclick: closeModal }, 'Close'),
    h('button', { class: 'btn', onclick: () => go('pull'), title: 'Copy the host folder to this Mac' }, '↓ Pull from host'),
    h('button', { class: 'btn primary', onclick: () => go('push'), title: 'Copy this Mac folder to the host' }, '↑ Push to host'));
  const busy = () => buttons.replaceChildren(h('button', { class: 'btn', onclick: () => api.cancelSync(p.id) }, 'Stop'));
  const finish = (res) => {
    syncView = null;
    if (!res.ok) log.textContent += `\n✕ ${res.error}`;
    else if (!res.files && !res.deletes) log.textContent += '\n✓ Already in sync.';
    else log.textContent += `\n✓ ${res.files} file(s) copied${res.deletes ? `, ${res.deletes} deleted` : ''}.`;
    log.scrollTop = log.scrollHeight;
    idle();
  };
  const real = async (v, dir) => {
    busy();
    log.textContent = `${route(v, dir)}\n`;
    let shown = 0;
    syncView = {
      projectId: p.id,
      append: (it) => {
        if (it.op === 'dir' || ++shown > 400) return;
        log.textContent += shown === 400 ? '  …\n' : `  ${it.op === 'delete' ? '✕' : dir === 'push' ? '↑' : '↓'} ${it.name}\n`;
        log.scrollTop = log.scrollHeight;
      },
    };
    finish(await api.sync(p.id, dir));
  };
  const go = async (dir) => {
    const v = read();
    if (!v.localDir || !v.remoteDir || !v.hostId) {
      log.textContent = 'Pick a folder on this Mac, a host and a folder on the host.';
      return;
    }
    if (!v.mirror) return real(v, dir);
    // Mirror mode can delete files: dry-run first and ask when anything would be removed.
    busy();
    log.textContent = `Checking ${route(v, dir)}…`;
    const dry = await api.sync(p.id, dir, { dryRun: true });
    if (!dry.ok) return finish(dry);
    const dels = dry.items.filter((x) => x.op === 'delete');
    if (!dels.length) return real(v, dir);
    log.textContent = `${route(v, dir)}\n\n${dels.length} file(s) would be DELETED on ${dir === 'push' ? v.hostId : 'this Mac'}:\n`
      + dels.slice(0, 60).map((x) => `  ✕ ${x.name}`).join('\n') + (dels.length > 60 ? `\n  …and ${dels.length - 60} more` : '')
      + `\n\n${dry.files} file(s) would be copied.`;
    buttons.replaceChildren(
      h('button', { class: 'btn', onclick: idle }, 'Back'),
      h('button', { class: 'btn danger', onclick: () => real(v, dir) }, `Delete ${dels.length} & sync`));
  };
  // Live sync: keeps both folders in sync continuously in the background (Mutagen).
  const liveRun = async (label, fn) => {
    log.textContent = label;
    const res = await fn();
    log.textContent = `${label}\n${res.ok ? '✓ Done.' : `✕ ${res.error}`}`;
    renderLive();
  };
  function renderLive() {
    const cur = S.state.projects.find((x) => x.id === p.id) || p;
    const st = liveState(cur);
    const raw = S.livesync?.[p.id];
    const head = h('label', {}, 'Live sync');
    if (!S.mutagen) {
      return liveBox.replaceChildren(head,
        h('span', { class: 'hint' }, 'Keeps both folders in sync all the time, in the background. It needs Mutagen.'),
        h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => {
          closeModal();
          api.op('createPane', p.id, { kind: 'shell', hostId: null, cwd: S.home, title: 'install mutagen' }).then((pane) =>
            setTimeout(() => api.write(pane.id, 'brew install mutagen-io/mutagen/mutagen\r'), 1200));
        } }, 'Install Mutagen (Homebrew)'), h('span', { class: 'hint' }, 'Restart Termer when it is done.')));
    }
    if (!st) {
      return liveBox.replaceChildren(head,
        h('span', { class: 'hint' }, 'Keep both folders in sync all the time, in the background, also while Termer is closed. Edits show on the other side within a second or two. Git folders are not synced.'),
        h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => {
          const v = read();
          if (!v.localDir || !v.remoteDir || !v.hostId) return (log.textContent = 'Pick a folder on this Mac, a host and a folder on the host.');
          liveRun(`Starting live sync ${v.localDir} ⇄ ${v.hostId}:${v.remoteDir}… (the first time installs Mutagen's agent on the host)`, () => api.liveSync(p.id));
        } }, 'Start live sync')));
    }
    const conflicts = (raw?.conflicts || []).slice(0, 10).map((c) => h('div', { class: 'conflict' },
      h('span', { class: 'name', title: 'Changed on both sides' }, c),
      h('button', { class: 'btn', onclick: () => liveRun(`Keeping the Mac version of ${c}…`, () => api.resolveConflict(p.id, c, 'local')) }, 'Keep Mac version'),
      h('button', { class: 'btn', onclick: () => liveRun(`Keeping the host version of ${c}…`, () => api.resolveConflict(p.id, c, 'remote')) }, 'Keep host version')));
    const details = raw?.problems || [];
    liveBox.replaceChildren(...[head,
      h('div', { class: `live-status ${st.cls}` }, h('i', { class: 'dot' }), `${cur.sync.localDir} ⇄ ${cur.sync.hostId}:${cur.sync.remoteDir} · ${st.label}`),
      conflicts.length ? h('div', { class: 'conflicts' }, h('span', { class: 'hint' }, 'Changed on both sides. Pick the copy to keep; the other is replaced.'), ...conflicts) : null,
      details.length ? h('pre', { class: 'sync-log' }, details.slice(0, 30).join('\n')) : null,
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: () => liveRun('Syncing now…', () => api.liveSyncControl(p.id, 'flush')) }, 'Sync now'),
        raw?.paused
          ? h('button', { class: 'btn', onclick: () => liveRun('Resuming…', () => api.liveSyncControl(p.id, 'resume')) }, 'Resume')
          : h('button', { class: 'btn', onclick: () => liveRun('Pausing…', () => api.liveSyncControl(p.id, 'pause')) }, 'Pause'),
        h('button', { class: 'btn', title: 'Apply changed folders or skip patterns', onclick: () => {
          read();
          liveRun('Restarting live sync…', () => api.liveSync(p.id));
        } }, 'Restart'),
        h('button', { class: 'btn danger', onclick: () => liveRun('Stopping live sync…', () => api.liveSyncControl(p.id, 'terminate')) }, 'Stop live sync')),
    ].filter(Boolean));
  }
  liveView = { projectId: p.id, refresh: () => liveBox.isConnected && renderLive() };
  renderLive();
  if (S.syncing?.includes(p.id)) {
    log.textContent = 'A sync is already running for this project.';
    busy();
  } else idle();
  if (start) go(start);
}

async function installHelpers(alias) {
  const m = modal(h('h2', {}, `Installing helpers on ${alias}…`), h('pre', {}, 'Connecting over ssh (needs key-based auth or an open connection)…'));
  const res = await api.installHelpers(alias);
  m.replaceChildren(
    h('h2', {}, res.ok ? `Helpers installed on ${alias}` : `Install failed on ${alias}`),
    h('pre', {}, res.output),
    h('div', { class: 'field' }, h('span', { class: 'hint' }, res.ok ? 'New agent panes on this host will report quota and can use `agt spawn`. Restart existing panes to pick it up.' : 'Open a shell to this host once to accept its key / type the password, then retry.')),
    h('div', { class: 'buttons' }, h('button', { class: 'btn primary', onclick: closeModal }, 'OK')));
}

let onModalClose = null;
function closeModal() {
  const done = onModalClose;
  onModalClose = null;
  done?.();
  $('#modal-root').replaceChildren();
  terms.get(focused.get(project().id))?.term.focus();
}

function modal(...children) {
  const box = h('div', { class: 'modal' }, ...children);
  const backdrop = h('div', { class: 'modal-backdrop', onmousedown: (e) => e.target === backdrop && closeModal() }, box);
  backdrop.addEventListener('keydown', (e) => e.key === 'Escape' && closeModal());
  onModalClose = null;
  $('#modal-root').replaceChildren(backdrop);
  setTimeout(() => box.querySelector('input, select, textarea, button.primary')?.focus(), 0);
  return box;
}

function confirmModal(title, text, label, run) {
  modal(h('h2', {}, title), h('div', { class: 'field' }, h('span', { class: 'hint' }, text)),
    h('div', { class: 'buttons' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => { closeModal(); run(); } }, label)));
}

// fields: [{ name, label, value, type: 'text'|'select'|'textarea'|'check', options, hint }]
function field(f) {
  let input;
  if (f.type === 'select') input = h('select', { name: f.name }, f.options.map(([v, l]) => h('option', { value: v, selected: String(v) === String(f.value ?? '') }, l)));
  else if (f.type === 'textarea') input = h('textarea', { name: f.name, placeholder: f.placeholder || '' }, f.value || '');
  else if (f.type === 'check') return h('label', { class: 'check' }, h('input', { type: 'checkbox', name: f.name, checked: !!f.value }), f.label);
  else input = h('input', { name: f.name, value: f.value ?? '', placeholder: f.placeholder || '', type: f.type || 'text' });
  return h('div', { class: 'field', 'data-field': f.name }, h('label', {}, f.label), input, f.hint ? h('span', { class: 'hint' }, f.hint) : null);
}

function readForm(box) {
  const out = {};
  for (const el of box.querySelectorAll('[name]')) out[el.name] = el.type === 'checkbox' ? el.checked : el.value;
  return out;
}

function formModal(title, fields, onSubmit, submitLabel = 'Save') {
  const submit = () => {
    if (onSubmit(readForm(box)) !== false) closeModal();
  };
  const box = modal(h('h2', {}, title), fields.map(field),
    h('div', { class: 'buttons' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), h('button', { class: 'btn primary', onclick: submit }, submitLabel)));
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.target.tagName === 'INPUT')) { e.preventDefault(); submit(); }
  });
  return box;
}

const hostOptions = () => [['', 'Local machine'], ...S.hosts.map((x) => [x.alias, x.label || x.alias])];

function openPaneModal({ kind = 'shell', hostId, role, place } = {}) {
  const p = project();
  const host = hostId !== undefined ? hostId : p.hostId || '';
  const agentProfiles = S.state.profiles.filter((x) => x.kind !== 'shell');
  const defaultCwd = (host || '') === (p.hostId || '') ? p.cwd : host ? hostDir(host) : S.home;
  let currentKind = kind;
  const seg = h('div', { class: 'seg' },
    h('button', { 'data-k': 'agent' }, 'Agent'),
    h('button', { 'data-k': 'shell' }, 'Shell'));
  const box = formModal('New pane', [
    { name: 'profileId', label: 'Agent', type: 'select', value: S.state.settings.lastProfile || agentProfiles[0]?.id, options: agentProfiles.map((x) => [x.id, x.name]) },
    { name: 'hostId', label: 'Where', type: 'select', value: host, options: hostOptions() },
    { name: 'cwd', label: 'Directory', value: defaultCwd },
    { name: 'title', label: 'Title', placeholder: 'optional' },
    { name: 'role', label: 'Role', type: 'select', value: role || (p.panes.some((x) => x.role === 'main') ? 'sub' : 'main'), options: [['main', 'Main (orchestrator, big pane)'], ['sub', 'Subagent (small pane)']] },
    { name: 'prompt', label: 'Initial prompt', type: 'textarea', placeholder: 'optional — task to start with', hint: 'Main agents are told they can delegate with `agt spawn`; subagents report back with `agt status done`.' },
  ], (v) => {
    const target = place?.target || focused.get(p.id);
    const fields = { kind: currentKind, hostId: v.hostId || null, cwd: v.cwd, title: v.title || undefined, role: v.role };
    if (terms.has(target)) fields.place = { target, side: place?.side || autoSide(target) };
    if (currentKind === 'agent') {
      Object.assign(fields, { profileId: v.profileId, prompt: v.prompt.trim() || undefined });
      api.op('setSettings', { lastProfile: v.profileId });
    }
    api.op('createPane', p.id, fields).then((pane) => setTimeout(() => focusPane(pane.id, true), 50));
  }, 'Open');
  box.querySelector('h2').after(h('div', { class: 'field' }, seg));
  const syncKind = () => {
    for (const b of seg.children) b.classList.toggle('on', b.dataset.k === currentKind);
    for (const name of ['profileId', 'prompt']) box.querySelector(`[data-field=${name}]`).style.display = currentKind === 'agent' ? '' : 'none';
  };
  seg.addEventListener('click', (e) => {
    if (!e.target.dataset.k) return;
    currentKind = e.target.dataset.k;
    syncKind();
  });
  box.querySelector('[name=hostId]').addEventListener('change', (e) => {
    box.querySelector('[name=cwd]').value = (e.target.value || '') === (p.hostId || '') ? p.cwd : e.target.value ? hostDir(e.target.value) : S.home;
  });
  syncKind();
}

function projectModal(existing, hostId) {
  const p = existing || {};
  formModal(existing ? `Edit ${p.name}` : 'New project', [
    ...(existing ? [] : [{ name: 'name', label: 'Name', placeholder: 'myapp' }]),
    { name: 'hostId', label: 'Default host for new panes', type: 'select', value: existing ? p.hostId || '' : hostId || '', options: hostOptions() },
    { name: 'cwd', label: 'Directory', value: p.cwd || (hostId ? hostDir(hostId) : S.home), hint: 'Local path, or a path on the host (~ allowed).' },
  ], (v) => {
    const fields = { hostId: v.hostId || null, cwd: v.cwd || (v.hostId ? hostDir(v.hostId) : S.home) };
    if (existing) api.op('updateProject', p.id, fields);
    else api.op('createProject', { name: v.name || 'project', ...fields }).then((np) => switchProject(np.id));
  }, existing ? 'Save' : 'Create');
}

// Settings, in tabs. opts.tab opens a tab; opts.host / opts.addHost pick a host on the Hosts tab.
let settingsTab = 'general';
function settingsModal(opts = {}) {
  const st = S.state.settings;
  const hostCtl = hostsPane(opts);
  const box = formModal('Settings', [
    { name: 'notify', label: 'Desktop notifications when an agent needs input or finishes', type: 'check', value: st.notify },
    { name: 'fontSize', label: 'Font size', type: 'number', value: st.fontSize || 11 },
    { name: 'subProfile', label: 'Default profile for `agt spawn`', type: 'select', value: st.subProfile || '', options: [['', 'Same as the parent agent'], ...S.state.profiles.filter((x) => x.kind !== 'shell').map((x) => [x.id, x.name])] },
    {
      name: 'profiles', label: 'Agent profiles (JSON)', type: 'textarea', value: JSON.stringify(S.state.profiles, null, 2),
      hint: 'kind: "claude" enables quota tap, orchestration hints and resume; "generic" runs any CLI. Fields: id, name, command, args, env, promptFlag, hints.',
    },
  ], (v) => {
    let profiles;
    try {
      profiles = JSON.parse(v.profiles);
      if (!Array.isArray(profiles) || profiles.some((x) => !x.id || !x.name)) throw new Error('each profile needs id and name');
    } catch (err) {
      box.querySelector('[data-field=profiles] .hint').textContent = `Invalid JSON: ${err.message}`;
      showTab('agents');
      return false;
    }
    const hostError = hostCtl.validate();
    if (hostError) {
      showTab('hosts');
      return false;
    }
    hostCtl.save();
    api.op('saveProfiles', profiles);
    api.op('setSettings', { notify: v.notify, fontSize: Number(v.fontSize) || 11, subProfile: v.subProfile, appearance: look, theme: mode.theme });
    saved = true;
    applyFont(Number(v.fontSize) || 11);
  });
  let saved = false;
  const before = look;
  const mode = { theme: st.theme || 'system' };
  const appearance = appearanceFields(mode);
  // Changes preview live; Cancel, Esc or clicking outside puts the saved look back.
  onModalClose = () => {
    if (saved) return;
    applyLook(before);
    if (mode.theme !== (st.theme || 'system')) api.op('previewTheme', st.theme || 'system');
  };
  box.querySelector('[data-field=profiles] textarea').style.minHeight = '220px';
  const quotaHelp = h('div', { class: 'field' },
    h('label', {}, 'Reporting quota from any agent'),
    h('pre', {}, `agt quota my-api "API agent" 5h=42@1767225600 day=10\n# or write ~/.agentterm/quota/<key>.json:\n{"label":"API agent","windows":[{"name":"5h","used_percentage":42,"resets_at":1767225600}]}`),
    h('span', { class: 'hint' }, `Control port ${S.control.port} · helpers in ~/.agentterm/bin`));
  const f = (name) => box.querySelector(`[data-field=${name}]`) || box.querySelector(`[name=${name}]`).closest('label');
  const panels = {
    general: h('div', {}, f('notify'), f('fontSize')),
    appearance: h('div', {}, appearance),
    hosts: h('div', {}, hostCtl.el),
    agents: h('div', {}, f('subProfile'), f('profiles'), quotaHelp),
  };
  const labels = { general: 'General', appearance: 'Appearance', hosts: 'Hosts', agents: 'Agents' };
  const bar = h('div', { class: 'settings-tabs' }, Object.keys(panels).map((k) => h('button', { 'data-k': k, onclick: () => showTab(k) }, labels[k])));
  function showTab(k) {
    settingsTab = k;
    for (const b of bar.children) b.classList.toggle('on', b.dataset.k === k);
    for (const [name, el] of Object.entries(panels)) el.hidden = name !== k;
  }
  box.classList.add('settings');
  box.querySelector('h2').after(bar, ...Object.values(panels));
  showTab(opts.tab || settingsTab);
}

// ---- hosts tab --------------------------------------------------------------------------

// Hosts from ~/.ssh/config keep their connection there (shown read-only); hosts added here store
// address, user, port and key in Termer. Label, notes, default folder and tmux work for both.
// Edits are kept as drafts and written when Settings is saved.
const HOST_FIELDS = ['label', 'notes', 'dir', 'tmux', 'hostname', 'user', 'port', 'identityFile', 'extraArgs'];
function hostsPane(opts) {
  let nextNew = 1;
  const items = S.hosts.map((host) => {
    const it = { ...host, key: host.alias };
    // Older custom hosts kept "user@address" in the alias; show it as address and user.
    if (it.custom && !it.hostname) {
      const [user, hostname] = it.alias.includes('@') ? it.alias.split('@') : ['', it.alias];
      Object.assign(it, { hostname, user: it.user || user });
    }
    return it;
  });
  const removed = new Set();
  const addItem = () => {
    const it = { key: `new-${nextNew++}`, isNew: true, custom: true, tmux: true, label: '', hostname: '', user: 'root', port: '' };
    items.push(it);
    select(it.key);
  };
  let current = null;
  const listEl = h('ul', { class: 'host-pick' });
  const formEl = h('div', { class: 'host-form' });
  const el = h('div', { class: 'hosts-pane' },
    h('div', { class: 'host-side' }, listEl, h('button', { class: 'btn', onclick: addItem }, '+ Add host')),
    formEl);
  const sub = (it) => (it.custom ? [it.user, it.hostname].filter(Boolean).join('@') : it.hostname || it.alias) + (it.port ? `:${it.port}` : '');
  function renderList() {
    listEl.replaceChildren(...items.filter((it) => !removed.has(it.key)).map((it) =>
      h('li', { class: it.key === current ? 'on' : '', onclick: () => select(it.key) },
        h('span', { class: 'name' }, it.label || it.alias || it.hostname || 'New host'),
        h('span', { class: 'sub' }, sub(it) || '—'))));
    if (!listEl.children.length) listEl.append(h('li', { class: 'empty' }, 'No hosts yet.'));
  }
  function input(it, k, attrs = {}) {
    const type = attrs.type || 'text';
    const el = type === 'textarea'
      ? h('textarea', { placeholder: attrs.placeholder || '', rows: 3 }, it[k] || '')
      : h('input', { type, value: it[k] ?? '', placeholder: attrs.placeholder || '', readonly: attrs.readonly });
    el.addEventListener('input', () => {
      it[k] = el.value;
      it.dirty = true;
      renderList();
    });
    return el;
  }
  const row = (label, control, hint) => h('div', { class: 'field' }, h('label', {}, label), control, hint ? h('span', { class: 'hint' }, hint) : null);
  function select(key) {
    current = key;
    renderList();
    const it = items.find((x) => x.key === key);
    if (!it) return formEl.replaceChildren(h('div', { class: 'hint' }, 'Pick a host, or add one.'));
    const keyInput = input(it, 'identityFile', { placeholder: '~/.ssh/id_ed25519 (optional)' });
    const status = h('pre', { class: 'host-status', hidden: true });
    const say = (text) => {
      status.hidden = false;
      status.textContent = text;
    };
    const testBtn = h('button', { class: 'btn', onclick: async () => {
      say('Connecting…');
      const res = await api.testHost(hostFields(it, true));
      say(res.ok ? `Connected: ${res.output}` : `Failed: ${res.output}`);
    } }, 'Test connection');
    const helpersBtn = h('button', { class: 'btn', disabled: it.isNew || it.dirty, title: it.isNew || it.dirty ? 'Save Settings first' : '', onclick: async () => {
      say('Installing helpers over ssh…');
      const res = await api.installHelpers(it.alias);
      say(res.output || (res.ok ? 'Done.' : 'Failed.'));
      if (res.ok) it.helpers = true;
    } }, it.helpers ? 'Reinstall helpers' : 'Install helpers');
    const tmux = h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: it.tmux !== false, onchange: (e) => { it.tmux = e.target.checked; it.dirty = true; } }), 'Keep sessions alive with tmux on the host');
    formEl.replaceChildren(...[
      row('Name', input(it, 'label', { placeholder: it.alias || 'prod-1' })),
      it.custom
        ? h('div', { class: 'grid2' },
            row('Address', input(it, 'hostname', { placeholder: '203.0.113.10 or vps.example.com' })),
            row('User', input(it, 'user', { placeholder: 'root' })),
            row('Port', input(it, 'port', { type: 'number', placeholder: '22' })),
            row('SSH key', h('div', { class: 'row' }, keyInput, h('button', { class: 'btn', onclick: async () => {
              const file = await api.pickFile('~/.ssh');
              if (!file) return;
              keyInput.value = file;
              keyInput.dispatchEvent(new Event('input'));
            } }, 'Choose…'))))
        : h('div', { class: 'grid2 readonly' },
            row('Alias', h('input', { value: it.alias, readonly: true })),
            row('Address', h('input', { value: it.hostname || it.alias, readonly: true })),
            row('User', h('input', { value: it.user || '', readonly: true, placeholder: '(ssh default)' })),
            row('Port', h('input', { value: it.port || '', readonly: true, placeholder: '22' }))),
      it.custom ? null : h('div', { class: 'field' }, h('span', { class: 'hint' }, 'From ~/.ssh/config: change the connection there.')),
      row('Default folder', input(it, 'dir', { placeholder: '~' }), 'New panes and projects on this host start here.'),
      row('Notes', input(it, 'notes', { type: 'textarea', placeholder: 'Provider, plan, region, what runs here…' })),
      it.custom ? row('Extra ssh options', input(it, 'extraArgs', { placeholder: '-o StrictHostKeyChecking=accept-new' })) : null,
      tmux,
      h('div', { class: 'row host-actions' },
        testBtn,
        helpersBtn,
        h('span', { class: `badge ${it.helpers ? 'ok' : ''}` }, it.helpers ? '✓ agt' : 'no agt'),
        h('span', { class: 'spacer' }),
        it.custom ? h('button', { class: 'btn danger', onclick: () => {
          removed.add(it.key);
          const next = items.find((x) => !removed.has(x.key));
          select(next?.key);
        } }, 'Remove host') : null),
      status,
      h('div', { class: 'field' }, h('span', { class: 'hint' }, 'Passwords are never stored. Use an SSH key, or open a shell once and type the password.')),
    ].filter(Boolean));
  }
  // Fields saved on the host; withAlias adds a temporary alias so an unsaved host can be tested.
  function hostFields(it, withAlias) {
    const out = {};
    for (const k of HOST_FIELDS) if (k in it) out[k] = typeof it[k] === 'string' ? it[k].trim() || undefined : it[k];
    out.port = out.port ? Number(out.port) : undefined;
    if (!it.custom) for (const k of ['hostname', 'user', 'port', 'identityFile', 'extraArgs']) delete out[k];
    if (withAlias) Object.assign(out, { alias: it.alias || it.key, custom: it.custom, fromConfig: !it.custom });
    return out;
  }
  const newAlias = (it) => {
    const base = (it.label || [it.user, it.hostname].filter(Boolean).join('@')).trim().replace(/\s+/g, '-');
    let alias = base;
    for (let n = 2; S.hosts.some((x) => x.alias === alias) || items.some((x) => x !== it && x.alias === alias); n++) alias = `${base}-${n}`;
    return alias;
  };
  renderList();
  if (opts.addHost) addItem();
  else select(opts.host || items[0]?.key);
  return {
    el,
    validate() {
      const bad = items.find((it) => !removed.has(it.key) && it.custom && (it.isNew || it.dirty) && !String(it.hostname || '').trim());
      if (!bad) return null;
      select(bad.key);
      formEl.querySelector('input')?.focus();
      const hint = h('span', { class: 'hint error' }, 'Enter the address (IP or domain) of this host.');
      formEl.prepend(hint);
      return 'missing address';
    },
    save() {
      for (const key of removed) {
        const it = items.find((x) => x.key === key);
        if (it && !it.isNew) api.op('removeHost', it.alias);
      }
      for (const it of items) {
        if (removed.has(it.key) || !(it.isNew || it.dirty)) continue;
        const fields = hostFields(it);
        if (it.isNew) api.op('setHost', newAlias(it), { ...fields, custom: true, helpers: false });
        else api.op('setHost', it.alias, fields);
      }
    },
  };
}

// Theme, color, image, strength and blur controls; every change previews at once.
// mode.theme holds the picked theme ('system' | 'light' | 'dark') for Settings to save.
function appearanceFields(mode) {
  const draft = { ...look };
  const themes = h('div', { class: 'seg' }, [['system', 'Same as macOS'], ['light', 'Light'], ['dark', 'Dark']].map(([id, label]) =>
    h('button', { 'data-k': id, onclick: () => { mode.theme = id; api.op('previewTheme', id); sync(); } }, label)));
  const set = (k, v) => {
    if (v == null || v === '') delete draft[k];
    else draft[k] = v;
    applyLook({ ...draft });
    sync();
  };
  const theme = baseTheme();
  const color = (key, fallback, label) => {
    const input = h('input', { type: 'color', value: draft[key] || fallback, oninput: (e) => set(key, e.target.value) });
    const reset = h('button', { class: 'btn', title: 'Follow the system light/dark theme', onclick: () => set(key, null) }, 'Default');
    return { input, reset, el: h('div', { class: 'look-item' }, h('label', {}, label), h('div', { class: 'row' }, input, reset)) };
  };
  const bg = color('bg', theme.background, 'Background');
  const fg = color('fg', theme.foreground, 'Text');
  const name = h('span', { class: 'hint look-file' });
  const pick = h('button', { class: 'btn', onclick: async () => set('image', await api.pickBackground()) }, 'Choose image…');
  const remove = h('button', { class: 'btn', onclick: () => set('image', null) }, 'Remove');
  const range = (key, min, max, def, label, unit) => {
    const out = h('span', { class: 'hint' });
    const input = h('input', { type: 'range', min, max, value: draft[key] ?? def, oninput: (e) => set(key, Number(e.target.value)) });
    return { input, out, unit, def, key, el: h('div', { class: 'look-item' }, h('label', {}, label, ' ', out), input) };
  };
  const strength = range('imageOpacity', 5, 100, 35, 'Image strength', '%');
  const blur = range('blur', 0, 20, 0, 'Image blur', 'px');
  function sync() {
    const theme = baseTheme();
    for (const b of themes.children) b.classList.toggle('on', b.dataset.k === mode.theme);
    bg.input.value = draft.bg || theme.background;
    fg.input.value = draft.fg || theme.foreground;
    bg.reset.disabled = !draft.bg;
    fg.reset.disabled = !draft.fg;
    name.textContent = draft.image ? decodeURIComponent(draft.image.split('/').pop().split('?')[0]) : 'No image';
    remove.disabled = !draft.image;
    for (const r of [strength, blur]) {
      r.out.textContent = `${draft[r.key] ?? r.def}${r.unit}`;
      r.el.classList.toggle('off', !draft.image);
    }
  }
  sync();
  // The default swatches follow the theme once it has switched.
  darkScheme.addEventListener('change', () => el.isConnected && sync());
  const el = h('div', { class: 'field look' },
    h('label', {}, 'Appearance'),
    h('div', { class: 'look-item' }, h('label', {}, 'Theme'), themes),
    h('div', { class: 'look-grid' }, bg.el, fg.el),
    h('div', { class: 'look-item' }, h('label', {}, 'Background image'), h('div', { class: 'row' }, pick, remove, name)),
    h('div', { class: 'look-grid' }, strength.el, blur.el),
    h('span', { class: 'hint' }, 'Every pane shows the image behind its own terminal. Changes show as you make them. The image is copied into ~/.agentterm, so moving the original is fine.'));
  return el;
}

function applyFont(size) {
  for (const [id, t] of terms) {
    t.term.options.fontSize = size;
    scheduleFit(id);
  }
}

// ---- wiring -----------------------------------------------------------------------------

const actions = {
  'new-pane': () => openPaneModal({ kind: 'shell' }),
  'new-agent': () => openPaneModal({ kind: 'agent' }),
  'new-project': () => projectModal(null),
  'add-host': () => settingsModal({ tab: 'hosts', addHost: true }),
  settings: settingsModal,
  'close-pane': () => focused.get(project().id) && closePane(focused.get(project().id)),
  'restart-pane': () => focused.get(project().id) && api.restart(focused.get(project().id)),
  'zoom-pane': () => focused.get(project().id) && toggleZoom(focused.get(project().id)),
  'next-pane': () => cyclePane(1),
  'prev-pane': () => cyclePane(-1),
  'next-project': () => cycleProject(1),
  'prev-project': () => cycleProject(-1),
  'layout-menu': () => {
    const r = $('#layout-btn').getBoundingClientRect();
    layoutMenu({ preventDefault() {}, clientX: r.left - 150, clientY: r.bottom + 4 });
  },
  'layout-focus': () => applyPreset('focus'),
  'layout-grid': () => applyPreset('grid'),
  'split-right': () => focused.get(project().id) && splitPane(focused.get(project().id), 'right'),
  'split-down': () => focused.get(project().id) && splitPane(focused.get(project().id), 'bottom'),
  'toggle-sidebar': () => setSidebar({ hidden: !S.state.settings.sidebarHidden }),
  'font-up': () => {
    const size = Math.min(24, (S.state.settings.fontSize || 11) + 1);
    S.state.settings.fontSize = size;
    api.op('setSettings', { fontSize: size });
    applyFont(size);
  },
  'font-down': () => {
    const size = Math.max(9, (S.state.settings.fontSize || 11) - 1);
    S.state.settings.fontSize = size;
    api.op('setSettings', { fontSize: size });
    applyFont(size);
  },
};

// ---- sidebar: show/hide, width, collapsible sections ---------------------------------------

function applySidebar() {
  const st = S.state.settings;
  $('#app').classList.toggle('no-sidebar', !!st.sidebarHidden);
  document.documentElement.style.setProperty('--sidebar', `${st.sidebarWidth || 268}px`);
  for (const sec of document.querySelectorAll('#sidebar section[data-sec]')) {
    sec.classList.toggle('collapsed', !!st.collapsed?.[sec.dataset.sec]);
  }
  for (const id of terms.keys()) scheduleFit(id);
}

function setSidebar({ hidden, width, collapsed }) {
  const st = S.state.settings;
  const fields = {};
  if (hidden !== undefined) fields.sidebarHidden = hidden;
  if (width !== undefined) fields.sidebarWidth = width;
  if (collapsed) fields.collapsed = { ...st.collapsed, ...collapsed };
  Object.assign(st, fields);
  applySidebar();
  api.op('setSettings', fields);
}

for (const h3 of document.querySelectorAll('#sidebar section[data-sec] > h3')) {
  h3.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    const sec = h3.parentElement.dataset.sec;
    setSidebar({ collapsed: { [sec]: !S.state.settings.collapsed?.[sec] } });
  });
}

$('#sidebar-resizer').addEventListener('dblclick', () => setSidebar({ hidden: true }));
$('#sidebar-resizer').addEventListener('mousedown', (e) => {
  e.preventDefault();
  const handle = e.target;
  const left = $('#sidebar').getBoundingClientRect().left;
  let width = S.state.settings.sidebarWidth || 268;
  handle.classList.add('dragging');
  document.body.classList.add('resizing-col');
  const move = (ev) => {
    width = Math.round(Math.max(170, Math.min(innerWidth * 0.5, ev.clientX - left)));
    document.documentElement.style.setProperty('--sidebar', `${width}px`);
  };
  const up = (ev) => {
    handle.classList.remove('dragging');
    document.body.classList.remove('resizing-col');
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    // Dragging well past the minimum width hides the sidebar entirely.
    if (ev.clientX - left < 110) setSidebar({ hidden: true });
    else setSidebar({ width });
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
});

document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-action]');
  if (a && actions[a.dataset.action]) actions[a.dataset.action]();
});

api.onMenu((name) => {
  if ($('#modal-root').children.length && name !== 'close-pane') return;
  if ($('#modal-root').children.length) return closeModal();
  actions[name]?.();
});

api.onState((next) => {
  S = next;
  // Not while Settings is open: that would undo the live preview.
  if (!onModalClose && JSON.stringify(S.state.settings.appearance || {}) !== JSON.stringify(look)) applyLook(S.state.settings.appearance || {});
  applySidebar();
  render();
});

api.onData((id, data) => {
  const t = terms.get(id);
  if (!t) return;
  t.leds.rx += data.length;
  if (!t.discard) t.term.write(data);
});

api.onTx((id, n) => {
  const t = terms.get(id);
  if (t) t.leds.tx += n;
});

api.onStatus((id, status) => {
  S.statuses[id] = { ...(S.statuses[id] || {}), status, alive: !['exited', 'disconnected'].includes(status) };
  const { pane, project: p } = findPane(id);
  if (pane) renderPaneHead(pane, p);
  renderTabs();
  renderAgents();
  renderProjects();
});

api.onLiveSync((states) => {
  S.livesync = states;
  renderProjects();
  liveView?.refresh();
});

api.onQuota((q) => {
  S.quota = q;
  renderQuota();
  for (const p of S.state.projects) for (const pane of p.panes) renderPaneHead(pane, p);
});

api.onOverview((o, fg) => {
  overview = o;
  const changed = JSON.stringify(fg || {}) !== JSON.stringify(foregrounds);
  foregrounds = fg || {};
  if (changed) for (const p of S.state.projects) for (const pane of p.panes) renderPaneHead(pane, p);
  renderAgents();
});

api.onAttention((id, text) => {
  const { project: p } = findPane(id);
  if (!p) return;
  const visible = p.id === project().id;
  if (!(visible && focused.get(p.id) === id && document.hasFocus())) {
    attention.add(id);
    terms.get(id)?.el.classList.add('attention');
    toast(text, id);
  }
  renderTabs();
});

api.onFocusPane((id) => focusPane(id, true));

// Hold-to-quit hint (Chrome style): fades in while ⌘Q is held, fades out when let go.
let quitHint = null;
api.onQuitHold((on) => {
  if (on) {
    quitHint?.remove();
    quitHint = h('div', { class: 'quit-hint' }, 'Hold ⌘Q to Quit');
    document.body.append(quitHint);
    requestAnimationFrame(() => quitHint?.classList.add('show'));
  } else if (quitHint) {
    const el = quitHint;
    quitHint = null;
    el.classList.remove('show');
    setTimeout(() => el.remove(), 200);
  }
});

api.onSyncLine((projectId, item) => syncView?.projectId === projectId && syncView.append(item));

setInterval(renderQuota, 30000);

// xterm measures the font when a terminal opens, so wait for SF Mono first.
Promise.all([api.getState(), document.fonts.load(`11px ${TERM_FONT}`).catch(() => {})]).then(([s]) => {
  S = s;
  applyLook(S.state.settings.appearance || {});
  applySidebar();
  render();
});
