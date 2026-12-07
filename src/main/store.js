// Persistent app state: projects (with their pane specs and layout), hosts, agent profiles.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const paths = require('./paths');

const id = () => crypto.randomBytes(5).toString('hex');

// What a team leader should know when picking an agent for a role (shown by `agt profiles`).
const DEFAULT_NOTES = {
  claude: 'Strongest reasoning; uses Claude quota. Use for architecture, tricky logic, integration and review.',
  'claude-2': 'Same model on the second Claude account (separate quota). Use for hard roles when the first account is busy.',
  agy: 'Antigravity: cheaper, separate quota. Good for well-specified, mechanical, low-risk roles: boilerplate, tests, docs, research, bulk edits. Review its output.',
};

function defaultProfiles() {
  const profiles = [
    { id: 'shell', name: 'Shell', command: '', kind: 'shell' },
    { id: 'claude', name: 'Claude', command: 'claude', kind: 'claude', env: {}, color: '#d97757' },
  ];
  const alt = path.join(paths.home, '.claude-2');
  if (fs.existsSync(alt)) {
    profiles.push({ id: 'claude-2', name: 'Claude (.claude-2)', command: 'claude', kind: 'claude', env: { CLAUDE_CONFIG_DIR: alt }, color: '#d97757' });
  }
  profiles.push({ id: 'agy', name: 'Antigravity', command: 'agy', kind: 'generic', env: {}, color: '#4c8bf5' });
  return profiles;
}

function defaults() {
  return {
    version: 1,
    activeProject: null,
    projects: [],
    hosts: [],
    profiles: defaultProfiles(),
    settings: { fontSize: 11, notify: true, subProfile: '' },
  };
}

let state = null;
let saveTimer = null;

function load() {
  try {
    state = { ...defaults(), ...JSON.parse(fs.readFileSync(paths.state, 'utf8')) };
  } catch {
    state = defaults();
  }
  if (!state.projects.length) {
    const p = { id: id(), name: 'default', cwd: paths.home, hostId: null, layout: { tree: null }, panes: [] };
    state.projects.push(p);
    state.activeProject = p.id;
  }
  return state;
}

function get() {
  return state || load();
}

function replace(next) {
  state = next;
  save();
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 300);
}

function flush() {
  clearTimeout(saveTimer);
  if (!state) return;
  fs.mkdirSync(paths.base, { recursive: true });
  const tmp = paths.state + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, paths.state);
}

function findPane(paneId) {
  for (const project of get().projects) {
    const pane = project.panes.find((p) => p.id === paneId);
    if (pane) return { project, pane };
  }
  return {};
}

module.exports = { DEFAULT_NOTES, id, load, get, replace, save, flush, findPane };
