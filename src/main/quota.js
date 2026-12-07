// Collects agent quota/usage snapshots:
//  - Claude Code: the statusline tap writes the statusline JSON (rate_limits 5h/7d, context, cost).
//  - Any other agent (agy, an API agent, ...): writes ~/.agentterm/quota/<key>.json in the generic
//    format {label, windows:[{name, used_percentage, resets_at}]}, or calls `agt quota`.
//  - Remote hosts with helpers installed are polled over the shared ssh control connection.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const paths = require('./paths');
const { sshArgs } = require('./commands');

const toMs = (v) => (v == null || v === '' ? null : typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v) || null);

function normalizeQuota(key, raw, updatedAt, source) {
  if (raw.rate_limits || key.startsWith('claude~')) {
    const rl = raw.rate_limits || {};
    const windows = [
      ['5h', rl.five_hour],
      ['7d', rl.seven_day],
      ['7d opus', rl.seven_day_opus],
      ['7d sonnet', rl.seven_day_sonnet],
    ]
      .filter(([, w]) => w && w.used_percentage != null)
      .map(([name, w]) => ({ name, pct: Number(w.used_percentage), resetsAt: toMs(w.resets_at ?? w.reset_at) }));
    return { key, source, agent: 'claude', label: `Claude · ${key.split('~')[1]}`, model: raw.model?.display_name || '', windows, updatedAt };
  }
  const windows = (raw.windows || []).map((w) => ({
    name: w.name,
    pct: Number(w.used_percentage ?? w.pct),
    resetsAt: toMs(w.resets_at ?? w.resetsAt),
  }));
  return { key, source, agent: raw.agent || 'custom', label: raw.label || key, model: raw.model || '', windows, updatedAt: toMs(raw.updated_at) || updatedAt };
}

function normalizeSession(raw, updatedAt) {
  return {
    ctxPct: raw.context_window?.used_percentage ?? null,
    costUsd: raw.cost?.total_cost_usd ?? null,
    model: raw.model?.display_name || '',
    sessionId: raw.session_id || null,
    transcriptPath: raw.transcript_path || null,
    updatedAt,
  };
}

class QuotaService extends EventEmitter {
  constructor() {
    super();
    this.quotas = {};   // "<source>|<key>" -> normalized quota
    this.sessions = {}; // paneId -> session info
    this.remoteHosts = () => [];
    this.port = 0;
  }

  start() {
    this.pollLocal();
    setInterval(() => this.pollLocal(), 3000);
    setInterval(() => this.pollRemote(), 60000);
    setTimeout(() => this.pollRemote(), 5000);
  }

  readDir(dir) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {}
    return files.map((f) => {
      const file = path.join(dir, f);
      try {
        return { name: f.slice(0, -5), mtime: fs.statSync(file).mtimeMs, raw: JSON.parse(fs.readFileSync(file, 'utf8')) };
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  pollLocal() {
    let changed = false;
    for (const f of this.readDir(paths.quota)) changed = this.setQuota(normalizeQuota(f.name, f.raw, f.mtime, 'local')) || changed;
    for (const f of this.readDir(paths.sessions)) changed = this.setSession(f.name, normalizeSession(f.raw, f.mtime)) || changed;
    if (changed) this.emit('change');
  }

  pollRemote() {
    const script =
      'cd ~/.agentterm 2>/dev/null || exit 0; for f in quota/*.json sessions/*.json; do [ -f "$f" ] || continue; ' +
      'printf "\\n##AT %s %s\\n" "$f" "$(date -r "$f" +%s 2>/dev/null || stat -c %Y "$f")"; cat "$f"; done';
    for (const host of this.remoteHosts()) {
      const args = [...sshArgs(host, this.port, { tty: false, forward: false }), script];
      args.unshift('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10');
      execFile('ssh', args, { timeout: 20000, maxBuffer: 4 << 20 }, (err, stdout) => {
        if (err && !stdout) return;
        let changed = false;
        for (const chunk of stdout.split('\n##AT ').slice(1)) {
          const nl = chunk.indexOf('\n');
          const [file, mtime] = chunk.slice(0, nl).split(' ');
          let raw;
          try {
            raw = JSON.parse(chunk.slice(nl + 1));
          } catch {
            continue;
          }
          const name = path.basename(file, '.json');
          const at = Number(mtime) * 1000 || Date.now();
          if (file.startsWith('quota/')) changed = this.setQuota(normalizeQuota(name, raw, at, host.alias)) || changed;
          else changed = this.setSession(name, normalizeSession(raw, at)) || changed;
        }
        if (changed) this.emit('change');
      });
    }
  }

  setQuota(q) {
    const id = `${q.source}|${q.key}`;
    const prev = this.quotas[id];
    if (prev && prev.updatedAt >= q.updatedAt) return false;
    this.quotas[id] = q;
    return true;
  }

  setSession(paneId, s) {
    const prev = this.sessions[paneId];
    if (prev && prev.updatedAt >= s.updatedAt) return false;
    this.sessions[paneId] = s;
    this.emit('session', paneId, s);
    return true;
  }

  // From `agt quota KEY LABEL name=pct[@reset]...`
  report(key, label, windows) {
    fs.mkdirSync(paths.quota, { recursive: true });
    const safe = key.replace(/[^\w.~-]/g, '_');
    const data = {
      label: label || key,
      updated_at: Date.now(),
      windows: windows.map((w) => {
        const [name, rest = ''] = w.split('=');
        const [pct, reset] = rest.split('@');
        return { name, used_percentage: Number(pct), resets_at: reset ? Number(reset) : null };
      }),
    };
    fs.writeFileSync(path.join(paths.quota, safe + '.json'), JSON.stringify(data));
    this.pollLocal();
  }

  snapshot() {
    return { quotas: Object.values(this.quotas), sessions: this.sessions };
  }
}

module.exports = { QuotaService };
