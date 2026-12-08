const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, Notification, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { fileURLToPath, pathToFileURL } = require('url');
const crypto = require('crypto');
const { execFile } = require('child_process');
const paths = require('./paths');
const store = require('./store');
const sshconfig = require('./sshconfig');
const commands = require('./commands');
const { PtyManager } = require('./ptys');
const { QuotaService } = require('./quota');
const { startControl } = require('./control');
const accounts = require('./accounts');
const sync = require('./sync');
const { LiveSync } = require('./livesync');

app.setName('Termer');

const ptys = new PtyManager();
const quota = new QuotaService();
let win = null;
let control = { port: 0, token: '' };
const userKilled = new Set();
const reconnects = new Map(); // paneId -> attempt count
const runningSince = new Map();

function installHelpers() {
  for (const dir of [paths.bin, paths.quota, paths.sessions, paths.controlSockets]) fs.mkdirSync(dir, { recursive: true });
  for (const name of ['agt', 'statusline-tap', 'termer-context']) {
    const dest = path.join(paths.bin, name);
    fs.copyFileSync(path.join(paths.resources, name), dest);
    fs.chmodSync(dest, 0o755);
  }
}

// Slash commands for every Claude account; never clobbers a copy the user took over.
const CLAUDE_COMMANDS = ['nightmode.md', 'team.md'];

// SessionStart hook in each account's settings.json: Claude started by hand in a Termer shell pane
// also learns to open subagents with `agt spawn` (the launch hint only reaches agent panes).
const HOOK_COMMAND = '~/.agentterm/bin/termer-context';
function installSessionHook() {
  for (const acct of accounts.claudeAccounts(store.get().profiles)) {
    if (!fs.existsSync(acct.dir)) continue;
    const file = path.join(acct.dir, 'settings.json');
    try {
      const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      const groups = (settings.hooks ??= {}).SessionStart ??= [];
      if (groups.some((g) => g.hooks?.some((x) => String(x.command).includes('termer-context')))) continue;
      groups.push({ hooks: [{ type: 'command', command: HOOK_COMMAND }] });
      fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
    } catch {} // unreadable settings.json: leave it alone
  }
}

// agy has the same kind of hook, in ~/.gemini/config/hooks.json (a lead agy pane gets no other hint).
function installAgyHook() {
  const file = path.join(paths.home, '.gemini', 'config', 'hooks.json');
  if (!fs.existsSync(path.dirname(file))) return;
  try {
    const hooks = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
    if (hooks['termer-context']) return;
    hooks['termer-context'] = { SessionStart: [{ type: 'command', command: `${path.join(paths.bin, 'termer-context')} --agy` }] };
    fs.writeFileSync(file, JSON.stringify(hooks, null, 2) + '\n');
  } catch {} // unreadable hooks.json: leave it alone
}

function installClaudeCommands() {
  installSessionHook();
  installAgyHook();
  for (const name of CLAUDE_COMMANDS) {
    const src = fs.readFileSync(path.join(paths.resources, name), 'utf8');
    for (const acct of accounts.claudeAccounts(store.get().profiles)) {
      if (!fs.existsSync(acct.dir)) continue;
      const dest = path.join(acct.dir, 'commands', name);
      try {
        if (fs.existsSync(dest) && !fs.readFileSync(dest, 'utf8').includes('managed by AgentTerm')) continue;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, src);
      } catch {}
    }
  }
}

// ---- hosts & profiles -------------------------------------------------------------------

function hosts() {
  const overrides = new Map(store.get().hosts.map((h) => [h.alias, h]));
  const list = sshconfig.hosts().map((h) => ({ tmux: true, helpers: false, ...h, ...overrides.get(h.alias), fromConfig: true }));
  for (const h of overrides.values()) if (h.custom && !list.some((x) => x.alias === h.alias)) list.push({ tmux: true, ...h });
  return list;
}

const getHost = (alias) => (alias ? hosts().find((h) => h.alias === alias) || { alias, tmux: false } : null);
const getProfile = (id) => store.get().profiles.find((p) => p.id === id) || store.get().profiles[0];

// ---- broadcast --------------------------------------------------------------------------

const send = (channel, ...args) => win && !win.isDestroyed() && win.webContents.send(channel, ...args);

function fullState() {
  return {
    state: store.get(),
    hosts: hosts(),
    statuses: ptys.statuses(),
    quota: quota.snapshot(),
    accounts: accounts.claudeAccounts(store.get().profiles),
    control: { port: control.port },
    home: paths.home,
    syncing: sync.running(),
    syncExcludes: sync.DEFAULT_EXCLUDES,
    livesync: livesync.states,
    mutagen: livesync.available,
  };
}

const broadcastState = () => send('state', fullState());

let pending = new Map();
let flushTimer = null;
ptys.on('data', (id, d) => {
  pending.set(id, (pending.get(id) || '') + d);
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      for (const [pid, data] of pending) send('pty:data', pid, data);
      pending = new Map();
      flushTimer = null;
    }, 8);
  }
});

// `agt wait` long-polls: resolved when another pane in the same project settles or reports.
const waiters = new Set();
function wake(projectId, fromId, line) {
  for (const w of waiters) {
    if (w.projectId !== projectId || w.exclude === fromId) continue;
    w.lines.push(line);
    clearTimeout(w.debounce);
    w.debounce = setTimeout(() => w.finish(), 400);
  }
}

ptys.on('status', (id, status, prev) => {
  send('pty:status', id, status);
  const { pane, project } = store.findPane(id);
  if (!pane) return;
  if (['idle', 'input', 'exited', 'disconnected'].includes(status) && prev !== status) wake(project.id, id, `${pane.id}\t${JSON.stringify(pane.title)}\t${status}`);
  if (status === 'running') runningSince.set(id, runningSince.get(id) || Date.now());
  const ranFor = Date.now() - (runningSince.get(id) || Date.now());
  if (status !== 'running') runningSince.delete(id);
  const isAgent = pane.kind === 'agent';
  if (status === 'input' && isAgent) notify(`${pane.title} needs input`, project.name, id);
  else if (status === 'idle' && prev === 'running' && isAgent && ranFor > 15000) notify(`${pane.title} finished`, `${project.name} · ran ${Math.round(ranFor / 1000)}s`, id);
  else if (status === 'exited' && isAgent) notify(`${pane.title} exited`, project.name, id);
});

setInterval(() => {
  const overview = {};
  for (const project of store.get().projects) for (const p of project.panes) overview[p.id] = ptys.preview(p.id, 3);
  send('overview', overview, ptys.foregrounds());
}, 1000);

quota.on('change', () => send('quota', quota.snapshot()));
const livesync = new LiveSync();
livesync.on('change', (states) => send('livesync', states));
quota.on('session', (paneId, s) => {
  const { pane } = store.findPane(paneId);
  // Only resumable once the transcript exists (i.e. after the first message).
  const canResume = s.sessionId && (pane?.hostId || (s.transcriptPath && fs.existsSync(s.transcriptPath)));
  if (pane && canResume && pane.sessionId !== s.sessionId) {
    pane.sessionId = s.sessionId;
    store.save();
  }
});
quota.remoteHosts = () => {
  const live = new Set();
  for (const project of store.get().projects) for (const p of project.panes) if (p.hostId && ptys.snapshot(p.id)?.alive) live.add(p.hostId);
  return hosts().filter((h) => h.helpers && live.has(h.alias));
};

function notify(title, body, paneId) {
  if (!store.get().settings.notify || (win && win.isFocused())) {
    send('attention', paneId, title);
    return;
  }
  const n = new Notification({ title, body, silent: false });
  n.on('click', () => {
    win?.show();
    win?.focus();
    send('focus-pane', paneId);
  });
  n.show();
  send('attention', paneId, title);
}

// ---- panes ------------------------------------------------------------------------------

// A local Claude session can only be resumed from the account (config dir) that recorded it.
function resumable(sessionId, profile) {
  const dir = path.join(profile.env?.CLAUDE_CONFIG_DIR || path.join(paths.home, '.claude'), 'projects');
  try {
    return fs.readdirSync(dir).some((p) => fs.existsSync(path.join(dir, p, `${sessionId}.jsonl`)));
  } catch {
    return false;
  }
}

function launch(paneId) {
  const { pane, project } = store.findPane(paneId);
  if (!pane) return null;
  const host = getHost(pane.hostId);
  const profile = pane.kind === 'agent' ? getProfile(pane.profileId) : null;
  if (pane.sessionId && !host && profile?.kind === 'claude' && !resumable(pane.sessionId, profile)) {
    pane.sessionId = null;
    try {
      fs.unlinkSync(path.join(paths.sessions, paneId + '.json'));
    } catch {}
    store.save();
    setImmediate(broadcastState);
  }
  const spec = commands.build(pane, { project, host, profile, port: control.port, token: control.token });
  userKilled.delete(paneId);
  const startedAt = Date.now();
  const entry = ptys.start(paneId, spec, {
    screenStatus: profile?.kind === 'claude' ? 'claude' : profile?.command === 'agy' ? 'agy' : false,
    onExit: (code) => {
      if (userKilled.has(paneId) || !host || code !== 255 || !store.findPane(paneId).pane) return;
      // Dropped ssh connection: reconnect with backoff (tmux brings the session back).
      const tries = Date.now() - startedAt > 30000 ? 0 : reconnects.get(paneId) || 0;
      if (tries >= 6) return;
      reconnects.set(paneId, tries + 1);
      const delay = Math.min(30000, 2000 * 2 ** tries);
      ptys.data(ptys.panes.get(paneId), `\x1b[33m[Termer] connection lost, reconnecting in ${delay / 1000}s…\x1b[0m\r\n`);
      setTimeout(() => store.findPane(paneId).pane && !ptys.snapshot(paneId)?.alive && launch(paneId), delay);
    },
  });
  if (pane.prompt && !pane.promptSent) {
    pane.promptSent = true;
    store.save();
  }
  return entry;
}

function createPane(projectId, fields) {
  const project = store.get().projects.find((p) => p.id === projectId);
  if (!project) throw new Error('no such project');
  const n = project.panes.length + 1;
  const pane = {
    id: store.id(),
    kind: 'shell',
    role: fields.kind === 'agent' && !project.panes.some((p) => p.role === 'main') ? 'main' : 'sub',
    hostId: project.hostId || null,
    cwd: project.cwd,
    ...fields,
  };
  if (!pane.title) pane.title = pane.kind === 'agent' ? `${getProfile(pane.profileId).name} ${n}` : pane.hostId || 'shell';
  project.panes.push(pane);
  store.save();
  return pane;
}

function closePane(paneId) {
  const { project, pane } = store.findPane(paneId);
  if (!pane) return;
  userKilled.add(paneId);
  ptys.forget(paneId);
  project.panes = project.panes.filter((p) => p.id !== paneId);
  const host = getHost(pane.hostId);
  if (host?.tmux) {
    execFile('ssh', [...commands.sshArgs(host, control.port, { tty: false, forward: false }), `tmux kill-session -t at-${pane.id} 2>/dev/null`], { timeout: 15000 }, () => {});
  }
  try {
    fs.unlinkSync(path.join(paths.sessions, paneId + '.json'));
  } catch {}
  store.save();
}

const ops = {
  createProject({ name, cwd, hostId }) {
    const p = { id: store.id(), name: name || 'project', cwd: cwd || (hostId ? '~' : paths.home), hostId: hostId || null, layout: { tree: null }, panes: [] };
    store.get().projects.push(p);
    store.get().activeProject = p.id;
    return p;
  },
  updateProject(id, fields) {
    Object.assign(store.get().projects.find((p) => p.id === id) || {}, fields);
  },
  deleteProject(id) {
    const s = store.get();
    const project = s.projects.find((p) => p.id === id);
    if (!project) return;
    if (project.sync?.live) livesync.control(id, 'terminate');
    for (const pane of [...project.panes]) closePane(pane.id);
    s.projects = s.projects.filter((p) => p.id !== id);
    if (!s.projects.length) ops.createProject({ name: 'default' });
    if (s.activeProject === id) s.activeProject = s.projects[0].id;
  },
  setActive(id) {
    store.get().activeProject = id;
  },
  createPane: (projectId, fields) => createPane(projectId, fields),
  updatePane(id, fields) {
    Object.assign(store.findPane(id).pane || {}, fields);
  },
  movePane(id, toIndex) {
    const { project, pane } = store.findPane(id);
    if (!pane) return;
    project.panes = project.panes.filter((p) => p.id !== id);
    project.panes.splice(toIndex, 0, pane);
  },
  closePane,
  setHost(alias, fields) {
    const s = store.get();
    const existing = s.hosts.find((h) => h.alias === alias);
    if (existing) Object.assign(existing, fields);
    else s.hosts.push({ alias, ...fields });
    livesync.updateHosts(hosts());
  },
  removeHost(alias) {
    store.get().hosts = store.get().hosts.filter((h) => h.alias !== alias);
    livesync.updateHosts(hosts());
  },
  saveProfiles(profiles) {
    store.get().profiles = profiles;
  },
  trackAccount(dir, on) {
    accounts.setTracking(dir, on);
  },
  // Panes with Claude in front (agent panes, or claude typed into a shell) switch through their
  // own /nightmode command (it calls `agt nightmode`); everything else only gets the flag.
  setNightmode(id, on) {
    const { pane } = store.findPane(id);
    if (!pane) return;
    const isClaude = pane.kind === 'agent' ? getProfile(pane.profileId)?.kind === 'claude' : true;
    if (isClaude && ptys.claudeInFront(id)) sendText(id, on ? '/nightmode' : '/nightmode off');
    else pane.nightmode = on;
  },
  readNightLog(projectId) {
    const file = nightlogFile(projectId);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  },
  setSettings(fields) {
    Object.assign(store.get().settings, fields);
    if ('theme' in fields) {
      applyTheme(fields.theme);
      menu();
    }
  },
  // Settings shows the theme while it is being picked; Cancel sets the saved one back.
  previewTheme: (theme) => applyTheme(theme),
};

// Light or dark by the user's choice, or following macOS ('system'). Chromium's
// prefers-color-scheme follows nativeTheme, so the whole UI and the terminals switch with it.
const THEMES = ['system', 'light', 'dark'];
function applyTheme(theme) {
  nativeTheme.themeSource = THEMES.includes(theme) ? theme : 'system';
}

// ---- `agt` control API -------------------------------------------------------------------

function resolveTarget(project, target) {
  if (!target) throw new Error('missing pane (id or title)');
  const t = target.toLowerCase();
  const exact = project.panes.find((p) => p.id === target || p.title.toLowerCase() === t);
  if (exact) return exact;
  const prefix = project.panes.filter((p) => p.id.startsWith(target) || p.title.toLowerCase().startsWith(t));
  if (prefix.length === 1) return prefix[0];
  throw new Error(`no single pane matches "${target}" in this project; try \`agt list\``);
}

const KEYS = { enter: '\r', esc: '\x1b', tab: '\t', up: '\x1b[A', down: '\x1b[B', left: '\x1b[D', right: '\x1b[C', 'ctrl-c': '\x03', 'shift-tab': '\x1b[Z' };

function sendText(paneId, text, raw) {
  send('pty:tx', paneId, text.length + 1); // TX light on the receiving pane
  if (raw) return ptys.write(paneId, KEYS[text.toLowerCase()] ?? text);
  ptys.write(paneId, text);
  // Separate Enter so TUIs (Claude's input box) treat the text as typed, then submit it.
  setTimeout(() => ptys.write(paneId, '\r'), 150);
}

function descendants(project, id) {
  const out = [];
  const walk = (pid) => project.panes.filter((p) => p.parentId === pid).forEach((c) => { out.push(c); walk(c.id); });
  walk(id);
  return out;
}

const nightlogFile = (projectId) => path.join(paths.nightlog, `${projectId}.md`);

// `agt spawn --host`: a host by alias or name; "local" is this Mac.
function findHost(name) {
  const n = String(name).trim().toLowerCase();
  if (['local', 'localhost', 'mac'].includes(n)) return null;
  const all = hosts();
  const host = all.find((h) => h.alias.toLowerCase() === n) || all.find((h) => (h.label || '').toLowerCase() === n);
  if (!host) throw new Error(`unknown host ${name}; have: local, ${all.map((h) => h.alias).join(', ')}`);
  return host;
}

// Folder for a subagent moved to another machine: the same place in the project's synced folder
// when the parent works inside it, else the project folder there or the host's default folder.
function dirOn(project, fromHost, dir, toHost) {
  const cfg = project.sync;
  const local = cfg?.localDir && path.resolve(cfg.localDir.replace(/^~(?=\/|$)/, paths.home));
  if (cfg && !fromHost && toHost === cfg.hostId && local && (dir === local || dir.startsWith(local + '/'))) {
    return path.posix.join(cfg.remoteDir.replace(/\/+$/, ''), path.relative(local, dir).split(path.sep).join('/')) || cfg.remoteDir;
  }
  if (cfg && fromHost === cfg.hostId && !toHost) return local;
  if ((project.hostId || null) === (toHost || null)) return project.cwd;
  return toHost ? getHost(toHost)?.dir || '~' : paths.home;
}

const controlHandlers = {
  spawn({ pane: parentId, title, profile, cwd, prompt, host, worktree }) {
    const { project, pane: parent } = store.findPane(parentId);
    if (!project) throw new Error('unknown pane');
    if (!prompt) throw new Error('agt spawn needs a prompt');
    const profiles = store.get().profiles;
    const wanted = profile || store.get().settings.subProfile || parent.profileId || 'claude';
    const prof = profiles.find((p) => p.id === wanted || p.name.toLowerCase() === wanted.toLowerCase());
    if (!prof) throw new Error(`unknown profile ${wanted}; have: ${profiles.map((p) => p.id).join(', ')}`);
    let hostId = parent.hostId || null;
    let dir = cwd || parent.cwd;
    if (host) {
      hostId = findHost(host)?.alias || null;
      if (hostId !== (parent.hostId || null)) dir = dirOn(project, parent.hostId || null, dir, hostId);
    }
    const pane = createPane(project.id, {
      kind: 'agent', role: 'sub', profileId: prof.id, hostId, cwd: dir, prompt, parentId, title: title || undefined, nightmode: !!parent.nightmode,
      ...(worktree ? { worktree: true } : {}),
    });
    broadcastState();
    const where = hostId ? ` on ${hostId}:${dir}` : '';
    const warn = hostId && !getHost(hostId)?.helpers ? `\nwarning: helpers are not installed on ${hostId}, so this subagent cannot use agt (report back, spawn). Install them from Termer: Settings > Hosts > Install helpers.` : '';
    return `spawned ${pane.id} "${pane.title}"${where}${warn}`;
  },
  hosts({ pane: id }) {
    const { project } = store.findPane(id);
    const live = livesync.states;
    const rows = [['local', 'this Mac', '', project?.sync?.localDir ? `synced folder ${project.sync.localDir}` : '']];
    for (const h of hosts()) {
      const synced = project?.sync?.hostId === h.alias
        ? `synced folder ${h.alias}:${project.sync.remoteDir} <-> ${project.sync.localDir}${project.sync.live ? ` (live${live[project.id]?.status === 'watching' ? ', in sync' : ''})` : ' (manual push/pull)'}`
        : '';
      rows.push([h.alias, h.label && h.label !== h.alias ? h.label : '', h.helpers ? 'agt ok' : 'no agt helpers', [synced, h.notes].filter(Boolean).join(' · ')]);
    }
    return rows.map((r) => r.join('\t')).join('\n');
  },
  status({ pane: id, status, note }) {
    const { pane } = store.findPane(id);
    if (!pane) throw new Error('unknown pane');
    pane.report = { status, note, at: Date.now() };
    store.save();
    broadcastState();
    wake(store.findPane(id).project.id, id, `${pane.id}\t${JSON.stringify(pane.title)}\treport ${status}: ${note || ''}`);
    if (['done', 'input', 'error'].includes(status)) notify(`${pane.title}: ${status}`, note || '', id);
  },
  notify({ pane: id, message }) {
    const { pane } = store.findPane(id);
    notify(pane ? pane.title : 'Termer', message || '', id);
  },
  list({ pane: id }) {
    const { project } = store.findPane(id);
    if (!project) throw new Error('unknown pane');
    const st = ptys.statuses();
    return project.panes
      .map((p) => [p.id, p.role, JSON.stringify(p.title), st[p.id]?.status || 'stopped', p.report ? `${p.report.status}: ${p.report.note || ''}` : ''].join('\t'))
      .join('\n');
  },
  profiles() {
    return store.get().profiles
      .filter((p) => p.kind !== 'shell')
      .map((p) => `${p.id}\t${p.name}\t${p.notes || store.DEFAULT_NOTES[p.id] || (p.kind === 'claude' ? store.DEFAULT_NOTES.claude : '')}`)
      .join('\n');
  },
  read({ pane: id, target, lines }) {
    const { project } = store.findPane(id);
    if (!project) throw new Error('unknown pane');
    const t = resolveTarget(project, target);
    const st = ptys.statuses()[t.id]?.status || 'stopped';
    return `# ${t.title} [${t.id}] ${st}${t.report ? ` · ${t.report.status}: ${t.report.note || ''}` : ''}\n${ptys.screenText(t.id, Number(lines) || 40)}`;
  },
  send({ pane: id, target, text, raw }) {
    const { project } = store.findPane(id);
    if (!project) throw new Error('unknown pane');
    const t = resolveTarget(project, target);
    if (!ptys.snapshot(t.id)?.alive) throw new Error(`${t.title} is not running`);
    sendText(t.id, text || '', !!raw);
    return `sent to ${t.title} [${t.id}]`;
  },
  wait({ pane: id, timeout }) {
    const { project } = store.findPane(id);
    if (!project) throw new Error('unknown pane');
    const ms = Math.min(Number(timeout) || 300, 3600) * 1000;
    return new Promise((resolve) => {
      const w = { projectId: project.id, exclude: id, lines: [] };
      w.finish = () => {
        clearTimeout(w.timer);
        clearTimeout(w.debounce);
        waiters.delete(w);
        const head = w.lines.length ? `changed:\n${w.lines.join('\n')}` : 'timeout: nothing changed';
        resolve(`${head}\n\nall panes:\n${controlHandlers.list({ pane: id })}`);
      };
      w.timer = setTimeout(w.finish, ms);
      waiters.add(w);
    });
  },
  log({ pane: id, message, show }) {
    const { project, pane } = store.findPane(id);
    if (!project) throw new Error('unknown pane');
    const file = nightlogFile(project.id);
    if (show) return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '(log is empty)';
    if (!message) throw new Error('agt log MESSAGE');
    fs.mkdirSync(paths.nightlog, { recursive: true });
    const now = new Date();
    const stamp = `${now.toISOString().slice(0, 10)} ${now.toTimeString().slice(0, 5)}`;
    fs.appendFileSync(file, `- ${stamp} · ${pane.title}: ${message}\n`);
    broadcastState();
  },
  nightmode({ pane: id, mode }) {
    const { project, pane } = store.findPane(id);
    if (!project) throw new Error('unknown pane');
    const kids = descendants(project, id);
    if (mode === 'on' || mode === 'off') {
      const on = mode === 'on';
      pane.nightmode = on;
      for (const k of kids) {
        // Live Claude subagents get the command too, so they follow the same rules.
        const isClaude = k.kind === 'agent' && getProfile(k.profileId)?.kind === 'claude';
        if (isClaude && !!k.nightmode !== on && ptys.snapshot(k.id)?.alive) sendText(k.id, on ? '/nightmode' : '/nightmode off');
        k.nightmode = on;
      }
      store.save();
      broadcastState();
    }
    const night = [pane, ...kids].filter((p) => p.nightmode).map((p) => p.title);
    return `night mode ${pane.nightmode ? 'ON' : 'OFF'} for ${pane.title}${kids.length ? `; subagents in night mode: ${night.filter((t) => t !== pane.title).join(', ') || 'none'}` : ''}`;
  },
  quota({ key, label, w }) {
    if (!key) throw new Error('agt quota KEY LABEL name=pct[@reset]...');
    quota.report(key, label, [].concat(w || []));
  },
};

// ---- remote helper install ----------------------------------------------------------

function installRemoteHelpers(alias) {
  const host = getHost(alias);
  const read = (n) => fs.readFileSync(path.join(paths.resources, n), 'utf8');
  const script = [
    'set -e',
    'mkdir -p ~/.agentterm/bin ~/.agentterm/quota ~/.agentterm/sessions',
    "cat > ~/.agentterm/bin/agt <<'AGENTTERM_EOF'", read('agt'), 'AGENTTERM_EOF',
    "cat > ~/.agentterm/bin/statusline-tap <<'AGENTTERM_EOF'", read('statusline-tap'), 'AGENTTERM_EOF',
    'chmod +x ~/.agentterm/bin/agt ~/.agentterm/bin/statusline-tap',
    // every Claude account on the host: ~/.claude and ~/.claude-* (e.g. a claude2 alias)
    'dirs=$(ls -d ~/.claude ~/.claude-* 2>/dev/null || true); [ -n "$dirs" ] || dirs=~/.claude',
    ...CLAUDE_COMMANDS.flatMap((name) => [
      `cat > ~/.agentterm/${name} <<'AGENTTERM_EOF'`, read(name), 'AGENTTERM_EOF',
      `for d in $dirs; do f="$d/commands/${name}"; if [ ! -f "$f" ] || grep -q "managed by AgentTerm" "$f"; then mkdir -p "$d/commands"; cp ~/.agentterm/${name} "$f"; fi; done`,
    ]),
    "cat > ~/.agentterm/bin/termer-context <<'AGENTTERM_EOF'", read('termer-context'), 'AGENTTERM_EOF',
    'chmod +x ~/.agentterm/bin/termer-context',
    // add the SessionStart hook to each account's settings.json (needs python3; skipped otherwise)
    'if command -v python3 >/dev/null; then for d in $dirs; do [ -d "$d" ] && python3 - "$d/settings.json" <<\'AGENTTERM_EOF\' || echo "warning: could not add the session hook to $d/settings.json"',
    'import json, os, sys',
    'f = sys.argv[1]',
    's = json.load(open(f)) if os.path.exists(f) else {}',
    'g = s.setdefault("hooks", {}).setdefault("SessionStart", [])',
    'if not any("termer-context" in str(h.get("command")) for x in g for h in x.get("hooks", [])):',
    `    g.append({"hooks": [{"type": "command", "command": "${HOOK_COMMAND}"}]})`,
    '    json.dump(s, open(f, "w"), indent=2)',
    'AGENTTERM_EOF',
    'done; else echo "warning: python3 missing, Claude started by hand will not know about agt"; fi',
    // and to agy's hooks.json, when agy is set up on the host
    'if [ -d ~/.gemini/config ] && command -v python3 >/dev/null; then python3 - <<\'AGENTTERM_EOF\' || echo "warning: could not add the session hook to ~/.gemini/config/hooks.json"',
    'import json, os',
    'f = os.path.expanduser("~/.gemini/config/hooks.json")',
    's = json.load(open(f, encoding="utf-8-sig")) if os.path.exists(f) else {}',
    'if "termer-context" not in s:',
    '    s["termer-context"] = {"SessionStart": [{"type": "command", "command": os.path.expanduser("~/.agentterm/bin/termer-context") + " --agy"}]}',
    '    json.dump(s, open(f, "w"), indent=2)',
    'AGENTTERM_EOF',
    'fi',
    'command -v curl >/dev/null || echo "warning: curl missing, agt will not work"',
    'command -v tmux >/dev/null || echo "warning: tmux missing, sessions will not survive disconnects"',
    'echo installed',
  ].join('\n');
  return new Promise((resolve) => {
    const child = execFile('ssh', [...commands.sshArgs(host, control.port, { tty: false, forward: false }), 'sh -s'], { timeout: 60000 }, (err, stdout, stderr) => {
      const ok = !err && stdout.includes('installed');
      if (ok) {
        ops.setHost(alias, { helpers: true });
        store.save();
        broadcastState();
      }
      resolve({ ok, output: (stdout + stderr).trim() || String(err) });
    });
    child.stdin.end(script);
  });
}

// ---- IPC --------------------------------------------------------------------------------

ipcMain.handle('state:get', () => fullState());
ipcMain.handle('op', (_e, name, ...args) => {
  if (!ops[name]) throw new Error(`unknown op ${name}`);
  const result = ops[name](...args);
  store.save();
  broadcastState();
  return result;
});
ipcMain.handle('pty:attach', (_e, id) => {
  if (!ptys.snapshot(id)) launch(id);
  pending.delete(id); // already contained in the snapshot buffer
  return ptys.snapshot(id);
});
// Relaunch only once the old process is really gone, or start() would reuse it.
ipcMain.handle('pty:restart', async (_e, id) => {
  userKilled.add(id);
  ptys.kill(id);
  for (let i = 0; i < 60 && ptys.snapshot(id)?.alive; i++) await new Promise((r) => setTimeout(r, 50));
  if (ptys.snapshot(id)?.alive) ptys.kill(id, 'SIGKILL');
  for (let i = 0; i < 20 && ptys.snapshot(id)?.alive; i++) await new Promise((r) => setTimeout(r, 50));
  reconnects.delete(id);
  launch(id);
});
ipcMain.on('pty:write', (_e, id, data) => ptys.write(id, data));
ipcMain.on('pty:resize', (_e, id, cols, rows) => ptys.resize(id, cols, rows));
ipcMain.handle('helpers:install', (_e, alias) => installRemoteHelpers(alias));
ipcMain.on('open:external', (_e, url) => /^https?:\/\//.test(url) && shell.openExternal(url));
ipcMain.on('clipboard:write', (_e, text) => typeof text === 'string' && clipboard.writeText(text));
ipcMain.handle('dialog:file', async (_e, defaultPath) => {
  const dir = defaultPath?.startsWith('~') ? path.join(paths.home, defaultPath.slice(1)) : defaultPath || paths.home;
  const res = await dialog.showOpenDialog(win, { properties: ['openFile', 'showHiddenFiles'], defaultPath: dir });
  return res.canceled ? null : res.filePaths[0].replace(paths.home + '/', '~/');
});
// Settings ▸ Hosts "Test connection": one non-interactive ssh round trip with the host as edited
// (saved or not). BatchMode fails fast instead of waiting for a password.
ipcMain.handle('host:test', (_e, host) => new Promise((resolve) => {
  const args = commands.sshArgs({ tmux: false, ...host, helpers: false }, 0, { tty: false, forward: false });
  args.splice(-1, 0, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8');
  execFile('ssh', [...args, 'echo "$(whoami)@$(hostname) · $(uname -sr)"'], { timeout: 15000 }, (err, stdout, stderr) => {
    const lines = (err ? stderr || err.message : stdout).trim().split('\n').filter(Boolean);
    resolve({ ok: !err, output: lines.slice(-2).join('\n') || (err ? 'ssh failed' : 'ok') });
  });
}));
ipcMain.handle('dialog:folder', async (_e, defaultPath) => {
  const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: defaultPath || paths.home });
  return res.canceled ? null : res.filePaths[0];
});
// Settings ▸ Appearance image: copied into ~/.agentterm under a new name (so the page never shows a
// cached old one). Older copies go, except the one saved in settings, which Cancel falls back to.
ipcMain.handle('dialog:background', async () => {
  const res = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'heic', 'heif', 'tiff'] }] });
  if (res.canceled) return null;
  const src = res.filePaths[0];
  const ext = path.extname(src).toLowerCase();
  // Chromium can't show HEIC/TIFF (macOS wallpapers are HEIC): convert those to JPEG with sips.
  const convert = ['.heic', '.heif', '.tiff'].includes(ext);
  const dest = path.join(paths.base, `background-${Date.now()}${convert ? '.jpg' : ext}`);
  if (convert) await new Promise((resolve, reject) => execFile('sips', ['-s', 'format', 'jpeg', src, '--out', dest], (err) => (err ? reject(err) : resolve())));
  else fs.copyFileSync(src, dest);
  const keep = [dest, store.get().settings.appearance?.image].filter(Boolean).map((u) => (u.startsWith('file:') ? fileURLToPath(u) : u));
  for (const f of fs.readdirSync(paths.base)) {
    const full = path.join(paths.base, f);
    if (f.startsWith('background-') && !keep.includes(full)) fs.rmSync(full, { force: true });
  }
  return pathToFileURL(dest).href;
});
// Folder sync for a project (config in project.sync). Real runs are recorded in project.sync.last.
ipcMain.handle('sync:run', async (_e, projectId, direction, { dryRun = false } = {}) => {
  const project = store.get().projects.find((p) => p.id === projectId);
  const cfg = project?.sync;
  if (!cfg) return { ok: false, error: 'Set up sync for this project first.' };
  const started = sync.run(projectId, getHost(cfg.hostId), cfg, direction, { dryRun, onLine: (it) => !dryRun && send('sync:line', projectId, it) });
  broadcastState();
  const res = await started;
  if (!dryRun && res.code !== undefined) {
    cfg.last = { direction, at: Date.now(), ok: res.ok, files: res.files, deletes: res.deletes, error: res.error || undefined };
    store.save();
  }
  broadcastState();
  return { ...res, items: res.items?.slice(0, 1000) };
});
ipcMain.on('sync:cancel', (_e, projectId) => sync.cancel(projectId));
// Live sync (Mutagen) for a project's sync folders; project.sync.live records that it is on.
ipcMain.handle('livesync:start', async (_e, projectId) => {
  const project = store.get().projects.find((p) => p.id === projectId);
  const cfg = project?.sync;
  if (!cfg) return { ok: false, error: 'Set up sync for this project first.' };
  const res = await livesync.start(projectId, getHost(cfg.hostId), cfg, hosts());
  if (res.ok) {
    cfg.live = true;
    store.save();
    broadcastState();
  }
  return res;
});
// A conflict (one file changed on both sides) is settled by removing the losing copy; Mutagen then
// copies the kept one over. Only plain files, only inside the synced folders.
ipcMain.handle('livesync:resolve', async (_e, projectId, root, keep) => {
  const cfg = store.get().projects.find((p) => p.id === projectId)?.sync;
  if (!cfg?.live || !root || root.split('/').includes('..') || root.startsWith('/')) return { ok: false, error: 'bad conflict path' };
  if (keep === 'remote') {
    const file = path.join(cfg.localDir.replace(/^~(?=\/|$)/, paths.home), root);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return { ok: false, error: `${root} is not a file on this Mac` };
    fs.rmSync(file);
  } else {
    const dir = cfg.remoteDir.trim().replace(/^~\/?/, '') || '.';
    const target = `${dir}/${root}`;
    const res = await new Promise((resolve) => execFile('ssh', [...commands.sshArgs(getHost(cfg.hostId), 0, { tty: false, forward: false }),
      `cd ~ && [ -f ${commands.shq(target)} ] && rm -f -- ${commands.shq(target)}`], { timeout: 30000 }, (err, _o, e) => resolve({ ok: !err, error: String(e || err?.message || '').trim() })));
    if (!res.ok) return { ok: false, error: res.error || `${root} is not a file on the host` };
  }
  await livesync.control(projectId, 'flush');
  return { ok: true };
});
ipcMain.handle('livesync:control', async (_e, projectId, action) => {
  if (!['pause', 'resume', 'flush', 'terminate'].includes(action)) return { ok: false, error: `unknown action ${action}` };
  const res = await livesync.control(projectId, action);
  const cfg = store.get().projects.find((p) => p.id === projectId)?.sync;
  if (action === 'terminate' && cfg) {
    cfg.live = false;
    store.save();
    broadcastState();
  }
  return res;
});

// ---- window & menu ----------------------------------------------------------------------

function menu() {
  const cmd = (name) => () => send('menu', name);
  const template = [
    {
      role: 'appMenu',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: cmd('settings') },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        // ⌘Q is handled in holdToQuit (it must be held); clicking the item still quits at once.
        { label: `Quit ${app.name}`, accelerator: 'CmdOrCtrl+Q', registerAccelerator: false, click: () => app.quit() },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'Pane',
      submenu: [
        { label: 'New Pane…', accelerator: 'CmdOrCtrl+T', click: cmd('new-pane') },
        { label: 'New Agent…', accelerator: 'CmdOrCtrl+Shift+T', click: cmd('new-agent') },
        { label: 'Close Pane', accelerator: 'CmdOrCtrl+W', click: cmd('close-pane') },
        { label: 'Restart Pane', accelerator: 'CmdOrCtrl+Shift+R', click: cmd('restart-pane') },
        { type: 'separator' },
        { label: 'Zoom Pane', accelerator: 'CmdOrCtrl+Enter', click: cmd('zoom-pane') },
        { label: 'Next Pane', accelerator: 'CmdOrCtrl+]', click: cmd('next-pane') },
        { label: 'Previous Pane', accelerator: 'CmdOrCtrl+[', click: cmd('prev-pane') },
        { type: 'separator' },
        { label: 'Split Right', accelerator: 'CmdOrCtrl+D', click: cmd('split-right') },
        { label: 'Split Down', accelerator: 'CmdOrCtrl+Shift+D', click: cmd('split-down') },
        { label: 'Layout: Focus', accelerator: 'CmdOrCtrl+Alt+F', click: cmd('layout-focus') },
        { label: 'Layout: Grid', accelerator: 'CmdOrCtrl+Alt+G', click: cmd('layout-grid') },
      ],
    },
    {
      label: 'Project',
      submenu: [
        { label: 'New Project…', accelerator: 'CmdOrCtrl+Shift+N', click: cmd('new-project') },
        { label: 'Next Project', accelerator: 'CmdOrCtrl+Shift+]', click: cmd('next-project') },
        { label: 'Previous Project', accelerator: 'CmdOrCtrl+Shift+[', click: cmd('prev-project') },
        { label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+B', click: cmd('toggle-sidebar') },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Theme',
          submenu: [['system', 'Same as macOS'], ['light', 'Light'], ['dark', 'Dark']].map(([id, label]) => ({
            label, type: 'radio', checked: (store.get().settings.theme || 'system') === id,
            click: () => {
              ops.setSettings({ theme: id });
              store.save();
              broadcastState();
            },
          })),
        },
        { type: 'separator' },
        { label: 'Bigger Font', accelerator: 'CmdOrCtrl+=', click: cmd('font-up') },
        { label: 'Smaller Font', accelerator: 'CmdOrCtrl+-', click: cmd('font-down') },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ⌘Q quits only when held, so a stray press doesn't kill every pane. macOS sends no keyUp for Q
// while ⌘ is down, so a held Q is recognised by its key repeats: quit once the hold time has passed
// and Q is still repeating. A gap in the repeats, ⌘ going up or another key cancels.
// Like Chrome and Telegram, a centered hint shows and the window fades out while held.
const QUIT_HOLD_MS = 1000;
function holdToQuit(contents) {
  let start = 0;
  let lastQ = 0;
  let repeated = false;
  let watch = null;
  // The window fades out while ⌘Q is held and fades back in if it is let go.
  let fade = null;
  const fadeTo = (target, ms) => {
    clearInterval(fade);
    const w = BrowserWindow.fromWebContents(contents);
    if (!w || w.isDestroyed()) return;
    const from = w.getOpacity();
    const t0 = Date.now();
    fade = setInterval(() => {
      const k = Math.min(1, (Date.now() - t0) / ms);
      if (!w.isDestroyed()) w.setOpacity(from + (target - from) * k);
      if (k === 1) clearInterval(fade);
    }, 16);
  };
  const cancel = () => {
    if (!start) return;
    start = 0;
    clearInterval(watch);
    send('quit-hold', false);
    fadeTo(1, 180);
  };
  contents.on('before-input-event', (event, input) => {
    const q = input.key.toLowerCase() === 'q';
    if (input.type === 'keyDown' && q && input.meta && !input.control && !input.alt) {
      event.preventDefault();
      const now = Date.now();
      lastQ = now;
      if (!input.isAutoRepeat) {
        if (start) return;
        start = now;
        repeated = false;
        send('quit-hold', true, QUIT_HOLD_MS);
        fadeTo(0.15, QUIT_HOLD_MS);
        // Repeats start after the system's key-repeat delay; once they stop, Q was let go.
        watch = setInterval(() => Date.now() - lastQ > (repeated ? 250 : 2500) && cancel(), 100);
      } else if (start && (repeated = true) && now - start >= QUIT_HOLD_MS) {
        start = 0;
        clearInterval(watch);
        app.quit();
      }
    } else if (input.type === 'keyDown' || q || input.key === 'Meta') cancel();
  });
  contents.on('blur', cancel);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 920,
    minWidth: 800,
    minHeight: 500,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  holdToQuit(win.webContents);
  win.on('closed', () => (win = null));
}

app.whenReady().then(async () => {
  installHelpers();
  const s = store.load();
  applyTheme(s.settings.theme);
  installClaudeCommands();
  s.settings.controlPort ||= 47000 + Math.floor(Math.random() * 2000);
  s.settings.controlToken ||= crypto.randomBytes(16).toString('hex');
  control = (await startControl({ port: s.settings.controlPort, token: s.settings.controlToken, handlers: controlHandlers })) || control;
  if (control.port !== s.settings.controlPort) s.settings.controlPort = control.port;
  store.save();
  quota.port = control.port;
  quota.start();
  livesync.watch(hosts(), s.projects.some((p) => p.sync?.live));
  menu();
  createWindow();
  app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  store.flush();
  for (const id of ptys.panes.keys()) userKilled.add(id);
  ptys.killAll();
});
