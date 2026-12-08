// Project folder sync: rsync between a local folder and a folder on a host, over the host's
// shared ssh connection (same ControlMaster as the panes).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const paths = require('./paths');
const { sshArgs, sshTarget, shq } = require('./commands');

const RSYNC = ['/opt/homebrew/bin/rsync', '/usr/local/bin/rsync', '/usr/bin/rsync'].find((f) => fs.existsSync(f)) || 'rsync';
const DEFAULT_EXCLUDES = ['.DS_Store', 'node_modules', '.venv', '__pycache__', '.next'];

const jobs = new Map(); // projectId -> child process

const localPath = (dir) => path.resolve(String(dir).replace(/^~(?=\/|$)/, paths.home));
// rsync resolves relative remote paths against the remote home, so "~/x" becomes "x".
const remotePath = (dir) => String(dir).trim().replace(/^~\/?/, '') || '.';
const slash = (p) => p.replace(/\/*$/, '/');

// One line of --itemize-changes output -> { op: 'send'|'delete'|'dir', name } (or null).
function parseItem(line) {
  if (line.startsWith('*deleting')) return { op: 'delete', name: line.slice(9).trim() };
  const m = /^([<>ch.*][fdLDS][^ ]*) (.+)$/.exec(line);
  if (!m) return null;
  if (m[1][1] === 'd') return m[1][0] === 'c' ? { op: 'dir', name: m[2] } : null;
  return /^[<>c]/.test(m[1]) ? { op: 'send', name: m[2] } : null;
}

// cfg: { localDir, remoteDir, excludes: [], mirror, update }; direction: 'push' | 'pull'.
function run(projectId, host, cfg, direction, { dryRun = false, onLine } = {}) {
  return new Promise((resolve) => {
    if (jobs.has(projectId)) return resolve({ ok: false, error: 'A sync is already running for this project.' });
    if (!host) return resolve({ ok: false, error: 'Pick a host.' });
    if (!cfg.localDir || !cfg.remoteDir) return resolve({ ok: false, error: 'Pick both folders.' });
    const local = localPath(cfg.localDir);
    const remote = remotePath(cfg.remoteDir);
    if (direction === 'push' && !fs.existsSync(local)) return resolve({ ok: false, error: `Local folder not found: ${local}` });
    if (direction === 'pull' && !dryRun) fs.mkdirSync(local, { recursive: true });

    const ssh = sshArgs(host, 0, { tty: false, forward: false }).slice(0, -1);
    const args = ['-az', '--itemize-changes', '-e', ['ssh', ...ssh].map(shq).join(' ')];
    if (dryRun) args.push('--dry-run');
    if (cfg.mirror) args.push('--delete');
    if (cfg.update) args.push('--update');
    for (const x of cfg.excludes || []) if (x.trim()) args.push(`--exclude=${x.trim()}`);
    if (direction === 'push') args.push(`--rsync-path=mkdir -p ${shq(remote)} && rsync`);
    const src = direction === 'push' ? slash(local) : `${sshTarget(host)}:${slash(remote)}`;
    const dst = direction === 'push' ? `${sshTarget(host)}:${slash(remote)}` : slash(local);
    args.push(src, dst);

    const child = spawn(RSYNC, args, { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });
    jobs.set(projectId, child);
    const items = [];
    let err = '';
    let rest = '';
    child.stdout.on('data', (d) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        const it = parseItem(line);
        if (!it) continue;
        items.push(it);
        onLine?.(it);
      }
    });
    child.stderr.on('data', (d) => (err += d));
    const finish = (code, error) => {
      jobs.delete(projectId);
      const count = (op) => items.filter((x) => x.op === op).length;
      resolve({
        ok: code === 0, code, dryRun, direction, items,
        files: count('send'), deletes: count('delete'),
        error: code === 0 ? '' : error || err.trim() || `rsync exited with code ${code}`,
      });
    };
    child.on('error', (e) => finish(-1, e.message));
    child.on('close', (code, signal) => finish(code ?? -1, signal ? 'Cancelled.' : ''));
  });
}

function cancel(projectId) {
  jobs.get(projectId)?.kill('SIGTERM');
}

const running = () => [...jobs.keys()];

module.exports = { run, cancel, running, DEFAULT_EXCLUDES };
