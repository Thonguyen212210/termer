// Claude accounts (one per config dir used by a profile) and optional global quota tracking:
// pointing an account's statusLine at the tap records quota for every Claude session in that
// account, not only those started inside Termer. The tap still renders the original statusline.
const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const TAP = '~/.agentterm/bin/statusline-tap';

function readSettings(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  } catch {
    return null;
  }
}

function claudeAccounts(profiles) {
  const dirs = new Map();
  for (const p of profiles) {
    if (p.kind !== 'claude') continue;
    const dir = p.env?.CLAUDE_CONFIG_DIR || path.join(paths.home, '.claude');
    if (!dirs.has(dir)) dirs.set(dir, p.name);
  }
  return [...dirs].map(([dir, profileName]) => {
    const name = path.basename(dir);
    const cmd = readSettings(dir)?.statusLine?.command || '';
    return { key: `claude~${name}`, label: `Claude · ${name}`, dir, profileName, tracked: cmd.includes('statusline-tap') };
  });
}

function setTracking(dir, on) {
  const file = path.join(dir, 'settings.json');
  const settings = readSettings(dir) || {};
  const name = path.basename(dir);
  const saved = path.join(paths.origStatusline, name);
  const current = settings.statusLine?.command || '';
  if (on) {
    if (current.includes('statusline-tap')) return;
    if (fs.existsSync(file)) fs.copyFileSync(file, file + '.agentterm-bak');
    fs.mkdirSync(paths.origStatusline, { recursive: true });
    fs.writeFileSync(saved, current);
    settings.statusLine = { ...(settings.statusLine || {}), type: 'command', command: TAP };
  } else {
    if (!current.includes('statusline-tap')) return;
    let orig = '';
    try {
      orig = fs.readFileSync(saved, 'utf8').trim();
    } catch {}
    if (orig) settings.statusLine = { ...settings.statusLine, command: orig };
    else delete settings.statusLine;
  }
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

module.exports = { claudeAccounts, setTracking };
