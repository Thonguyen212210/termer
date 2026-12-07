// Reads concrete Host entries from ~/.ssh/config (following Include) for the host list.
const fs = require('fs');
const path = require('path');
const paths = require('./paths');

function expand(p) {
  if (p.startsWith('~')) p = path.join(paths.home, p.slice(1));
  if (!path.isAbsolute(p)) p = path.join(paths.home, '.ssh', p);
  return p;
}

function globFiles(pattern) {
  const dir = path.dirname(pattern);
  const re = new RegExp('^' + path.basename(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
  try {
    return fs.readdirSync(dir).filter((f) => re.test(f)).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

function parse(file, out, seen) {
  if (seen.has(file)) return;
  seen.add(file);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  let current = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(\S+)\s*=?\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].replace(/^"|"$/g, '');
    if (key === 'include') {
      for (const pat of value.split(/\s+/)) globFiles(expand(pat)).forEach((f) => parse(f, out, seen));
    } else if (key === 'host') {
      current = value.split(/\s+/).filter((h) => !/[*?!]/.test(h)).map((alias) => {
        const entry = out.get(alias) || { alias };
        out.set(alias, entry);
        return entry;
      });
    } else if (key === 'match') {
      current = [];
    } else if (['hostname', 'user', 'port'].includes(key)) {
      for (const entry of current) if (!(key in entry)) entry[key] = value;
    }
  }
}

function hosts() {
  const out = new Map();
  parse(path.join(paths.home, '.ssh', 'config'), out, new Set());
  return [...out.values()];
}

module.exports = { hosts };
