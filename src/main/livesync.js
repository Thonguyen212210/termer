// Live folder sync: a Mutagen two-way sync session per project, running in the background, so
// both machines keep a full copy on their own disk. Editing on the Mac and agents working on
// the host are both local-disk fast; only the sync itself waits on the network.
//
// Termer runs its own Mutagen daemon (data in ~/.agentterm/mutagen), started with an ssh
// wrapper that knows the hosts added in Settings and reuses the panes' ssh connections. The
// daemon keeps syncing after Termer quits.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const paths = require('./paths');

const MUTAGEN = ['/opt/homebrew/bin/mutagen', '/usr/local/bin/mutagen'].find((f) => fs.existsSync(f)) || null;
const sshDir = path.join(paths.base, 'ssh');
const sshConfig = path.join(sshDir, 'config');
const dataDir = path.join(paths.base, 'mutagen');

const sessionName = (projectId) => `termer-${projectId}`;
const localPath = (dir) => path.resolve(String(dir).replace(/^~(?=\/|$)/, paths.home));

// ssh config for the daemon: hosts added in Settings (address, user, port, key), the panes'
// ControlMaster settings, then the user's own ~/.ssh/config.
function writeSshConfig(hosts) {
  fs.mkdirSync(sshDir, { recursive: true });
  const lines = ['# Written by Termer for live sync. Changes here are overwritten.', ''];
  for (const h of hosts) {
    if (!h.custom || !h.hostname) continue;
    lines.push(`Host ${h.alias}`, `  HostName ${h.hostname}`);
    if (h.user) lines.push(`  User ${h.user}`);
    if (h.port) lines.push(`  Port ${h.port}`);
    if (h.identityFile) lines.push(`  IdentityFile ${h.identityFile}`, '  IdentitiesOnly yes');
    lines.push('');
  }
  lines.push('Host *', '  ControlMaster auto', `  ControlPath ${paths.controlSockets}/%C`, '  ControlPersist 10m', '  ServerAliveInterval 30', '');
  lines.push('Match all', `  Include ${path.join(paths.home, '.ssh', 'config')}`, '');
  fs.writeFileSync(sshConfig, lines.join('\n'));
  for (const tool of ['ssh', 'scp']) {
    const file = path.join(sshDir, tool);
    fs.writeFileSync(file, `#!/bin/sh\nexec /usr/bin/${tool} -F ${JSON.stringify(sshConfig)} "$@"\n`, { mode: 0o755 });
  }
}

// Remote endpoint for Mutagen. Hosts added in Settings are named by alias (resolved through the
// config above); an older custom host's alias may itself be "user@address".
const endpoint = (host, dir) => `${host.alias}:${String(dir).trim() || '~'}`;

function mutagen(args, { timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    if (!MUTAGEN) return resolve({ ok: false, out: '', err: 'Mutagen is not installed.' });
    const env = { ...process.env, MUTAGEN_DATA_DIRECTORY: dataDir, MUTAGEN_SSH_PATH: sshDir };
    execFile(MUTAGEN, args, { env, timeout, maxBuffer: 8 * 1024 * 1024 }, (error, out, err) => {
      resolve({ ok: !error, out: String(out), err: String(err || error?.message || '').trim() });
    });
  });
}

class LiveSync extends EventEmitter {
  constructor() {
    super();
    this.available = !!MUTAGEN;
    this.states = {}; // projectId -> { status, paused, conflicts, problems, error, connected }
    this.timer = null;
  }

  async ensureDaemon(hosts) {
    writeSshConfig(hosts);
    fs.mkdirSync(dataDir, { recursive: true });
    return mutagen(['daemon', 'start']);
  }

  // cfg: project.sync ({ localDir, remoteDir, excludes }); host: from hosts().
  async start(projectId, host, cfg, hosts) {
    if (!this.available) return { ok: false, error: 'Mutagen is not installed.' };
    if (!host) return { ok: false, error: 'Pick a host.' };
    if (!cfg.localDir || !cfg.remoteDir) return { ok: false, error: 'Pick both folders.' };
    const local = localPath(cfg.localDir);
    fs.mkdirSync(local, { recursive: true });
    const daemon = await this.ensureDaemon(hosts);
    if (!daemon.ok) return { ok: false, error: daemon.err };
    await mutagen(['sync', 'terminate', sessionName(projectId)]);
    const args = ['sync', 'create', `--name=${sessionName(projectId)}`, '--label=termer=1', '--ignore-vcs', '--mode=two-way-safe',
      // Mutagen's default for new files is 0600; use what a normal checkout would have.
      '--default-file-mode=0644', '--default-directory-mode=0755'];
    for (const x of cfg.excludes || []) if (x.trim()) args.push(`--ignore=${x.trim()}`);
    args.push(local, endpoint(host, cfg.remoteDir));
    // The first connection installs Mutagen's agent on the host, which can take a while.
    const res = await mutagen(args, { timeout: 180000 });
    this.poll();
    return res.ok ? { ok: true } : { ok: false, error: res.err || 'mutagen sync create failed' };
  }

  async control(projectId, action) {
    const res = await mutagen(['sync', action, sessionName(projectId)], { timeout: action === 'flush' ? 120000 : 30000 });
    if (action === 'terminate') delete this.states[projectId];
    this.poll();
    return res.ok ? { ok: true } : { ok: false, error: res.err };
  }

  async poll() {
    if (!this.available) return;
    const res = await mutagen(['sync', 'list', '--label-selector=termer=1', '--template={{json .}}'], { timeout: 15000 });
    if (!res.ok) return;
    let list = [];
    try {
      list = JSON.parse(res.out || '[]') || [];
    } catch {
      return;
    }
    const next = {};
    for (const s of list) {
      const id = String(s.name || '').replace(/^termer-/, '');
      if (!id) continue;
      next[id] = {
        status: s.status || '',
        paused: !!s.paused,
        connected: !!(s.alpha?.connected && s.beta?.connected),
        conflicts: (s.conflicts || []).map((c) => c.root),
        problems: [...(s.alpha?.scanProblems || []), ...(s.beta?.scanProblems || []), ...(s.alpha?.transitionProblems || []), ...(s.beta?.transitionProblems || [])].map((p) => `${p.path}: ${p.error}`),
        error: s.lastError || '',
        cycles: s.successfulCycles || 0,
      };
    }
    if (JSON.stringify(next) !== JSON.stringify(this.states)) {
      this.states = next;
      this.emit('change', next);
    }
  }

  // The ssh wrapper reads its config on every connection, so host edits apply right away.
  updateHosts(hosts) {
    if (this.available && fs.existsSync(sshDir)) writeSshConfig(hosts);
  }

  // Polls while Termer runs. The daemon is started at launch when any project has live sync.
  watch(hosts, anyLive) {
    if (!this.available) return;
    if (anyLive) this.ensureDaemon(hosts).then(() => this.poll());
    this.timer ||= setInterval(() => this.poll(), 3000);
  }
}

module.exports = { LiveSync, mutagenPath: MUTAGEN };
