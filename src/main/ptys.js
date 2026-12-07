// Runs pane processes and infers each pane's status (running / idle / needs input / exited).
const pty = require('node-pty');
const { Terminal } = require('@xterm/headless');
const path = require('path');

const SHELLS = /^-?(zsh|bash|fish|sh|dash|ksh|tcsh)$/;
const { EventEmitter } = require('events');

const SCROLLBACK = 256 * 1024;
const IDLE_MS = 1500;
const INPUT_PATTERNS = [
  /Do you want to (proceed|make this edit|create|run|allow)/i,
  /❯\s*1\.\s*Yes/,
  /\((y\/n|yes\/no)\)\s*\??\s*$/im,
  /\[(y\/N|Y\/n)\]\s*$/m,
  /Allow (once|always|this)/i,
  /Press Enter to/i,
  /(password|passphrase)( for [^:]+)?:\s*$/im,
  /Are you sure you want to continue connecting/,
  /Waiting for (your )?(approval|confirmation)/i,
  /Enter to (confirm|select)/i,
  /Do you trust|trust (this|the) (folder|workspace|directory)/i,
  /Esc to cancel/i,
];
// Agent TUIs that are busy but momentarily quiet (long tool call) still show this.
const BUSY_PATTERN = /esc to interrupt/i;
// Claude Code's working line, e.g. "✻ Cooking… (5s · ↓ 1.2k tokens · esc to interrupt)".
const CLAUDE_BUSY = /esc to interrupt|…\s*\(\d+[smh]/i;
// agy's working state: a braille spinner line ("⣷  Generating...") and an "esc to cancel" footer.
// That footer is not a question, so for agy "Esc to cancel" alone never means needs input.
const AGY_BUSY = /^\s*[\u2800-\u28ff]\s+\S|^\s*esc to cancel\b/im;
const AGY_INPUT = INPUT_PATTERNS.filter((re) => !/Esc to cancel/.test(re.source));
// agy's footer, idle or working: "? for shortcuts   auto · Gemini 3.8 Flash · medium". Lets a shell
// pane (e.g. ssh to a server) running agy be recognised from its screen alone.
const AGY_FOOTER = /^\s*(\? for shortcuts|esc to cancel)\s{2,}.*\S · .+ · \S/;
const SCREENS = {
  claude: { busy: CLAUDE_BUSY, input: INPUT_PATTERNS },
  agy: { busy: AGY_BUSY, input: AGY_INPUT },
};

// Used for the ssh/agent output we inject ourselves; screen text comes from the headless terminal.
const stripAnsi = (s) =>
  s
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[\d*C/g, ' ')
    .replace(/\x1b\[[\d;]*[HfABEFd]/g, '\n')
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r/g, '');

class PtyManager extends EventEmitter {
  constructor() {
    super();
    this.panes = new Map();
    this.timer = setInterval(() => this.tick(), 500);
  }

  // screenStatus ('claude' | 'agy'): decide the status from what the screen shows instead of
  // output volume. Their idle prompts repaint and their working lines can go quiet.
  start(paneId, launch, { onExit, screenStatus = false } = {}) {
    const existing = this.panes.get(paneId);
    if (existing && existing.proc) return existing;
    const entry = existing || { id: paneId, buffer: '', cols: 100, rows: 30 };
    // Headless mirror of the pane, so status detection reads the real screen, not raw bytes.
    entry.screen ||= new Terminal({ cols: entry.cols, rows: entry.rows, scrollback: 100, allowProposedApi: true });
    Object.assign(entry, { status: 'starting', lastData: Date.now(), startedAt: Date.now(), exitCode: null, bell: false, lastInput: 0 });
    // Plain local shells: the foreground process tells us whether a command is running.
    entry.localShell = launch.args.length === 1 && launch.args[0] === '-l' && launch.file !== 'ssh';
    entry.screenStatus = screenStatus;
    try {
      entry.proc = pty.spawn(launch.file, launch.args, {
        name: 'xterm-256color', cols: entry.cols, rows: entry.rows, cwd: launch.cwd, env: launch.env,
      });
    } catch (err) {
      entry.proc = null;
      this.panes.set(paneId, entry);
      this.data(entry, `\r\n\x1b[31m[Termer] failed to start ${launch.file}: ${err.message}\x1b[0m\r\n`);
      this.setStatus(entry, 'exited');
      return entry;
    }
    this.panes.set(paneId, entry);
    entry.proc.onData((d) => this.data(entry, d));
    entry.proc.onExit(({ exitCode }) => {
      entry.proc = null;
      entry.exitCode = exitCode;
      this.data(entry, `\r\n\x1b[2m[process exited with code ${exitCode}]\x1b[0m\r\n`);
      this.setStatus(entry, exitCode === 255 && launch.file === 'ssh' ? 'disconnected' : 'exited');
      onExit && onExit(exitCode);
    });
    return entry;
  }

  data(entry, d) {
    entry.buffer = (entry.buffer + d).slice(-SCROLLBACK);
    entry.screen.write(d);
    const now = Date.now();
    // A burst is output without a gap of more than a second; only a sustained one means work.
    if (now - entry.lastData > 1000) entry.burstStart = now;
    entry.lastData = now;
    if (d.includes('\x07') && !/\x1b\][^\x07]*\x07/.test(d)) entry.bell = true;
    this.emit('data', entry.id, d);
    // Output right after a resize is the app redrawing; right after a keystroke it is the echo.
    // An idle TUI repainting itself (statusline refresh, notices) is a short burst; ignore it.
    const redraw = now - (entry.resizedAt || 0) < 1000;
    const echo = now - entry.lastInput < 250;
    // Claude panes are judged by screenTick alone, so a prompt that keeps repainting stays 'input'.
    if (this.screenDriven(entry)) return;
    const sustained = now - entry.burstStart >= 700;
    if (entry.proc && sustained && !redraw && !echo && entry.status !== 'running' && Date.now() - entry.startedAt > 300) this.setStatus(entry, 'running');
  }

  tick() {
    const now = Date.now();
    for (const entry of this.panes.values()) {
      if (!entry.proc) continue;
      if (!entry.screenStatus) this.detectTui(entry, now);
      if (this.screenDriven(entry)) {
        this.screenTick(entry, now);
        continue;
      }
      const fgBusy = entry.localShell && !SHELLS.test(this.foreground(entry));
      if (fgBusy && entry.status === 'idle') this.setStatus(entry, 'running');
      if (entry.status === 'idle' || entry.status === 'input') continue;
      if (now - entry.lastData < IDLE_MS) continue;
      if (fgBusy && !/^(claude|agy|codex|gemini)$/.test(this.foreground(entry))) continue; // silent command still running
      const screen = this.screenLines(entry).join('\n');
      if (BUSY_PATTERN.test(screen)) continue;
      this.setStatus(entry, entry.bell || INPUT_PATTERNS.some((re) => re.test(screen)) ? 'input' : 'idle');
      entry.bell = false;
    }
  }

  // Claude and agy panes, and shells where the user started one of them by hand: local shells by
  // their foreground process, others (ssh) by agy's footer on screen.
  screenDriven(entry) {
    if (entry.screenStatus) return entry.screenStatus;
    const fg = entry.localShell && this.foreground(entry);
    return SCREENS[fg] ? fg : entry.tui || false;
  }

  // Keeps entry.tui = 'agy' while agy's footer is on screen (and a few seconds after, so a dialog
  // that hides the footer doesn't drop it).
  detectTui(entry, now) {
    const tail = this.screenLines(entry).filter((l) => l.trim()).slice(-4);
    if (tail.some((l) => AGY_FOOTER.test(l))) entry.tuiSeen = now;
    entry.tui = now - (entry.tuiSeen || 0) < 5000 ? 'agy' : null;
  }

  screenTick(entry, now) {
    if (now - entry.startedAt < 1500) return;
    const rules = SCREENS[this.screenDriven(entry)] || SCREENS.claude;
    const screen = this.screenLines(entry).join('\n');
    let status;
    if (rules.input.some((re) => re.test(screen)) || entry.bell) status = 'input';
    else if (rules.busy.test(screen)) status = 'running';
    // Fallback if the working line ever changes: long continuous output still counts.
    else if (now - entry.lastData < IDLE_MS && now - entry.burstStart >= 4000) status = 'running';
    else status = 'idle';
    entry.bell = false;
    this.setStatus(entry, status);
  }

  foreground(entry) {
    try {
      return path.basename(entry.proc?.process || '');
    } catch {
      return '';
    }
  }

  // Foreground command of each local shell pane (empty when the shell itself is in front), or the
  // agent TUI recognised on screen in other shells.
  foregrounds() {
    const out = {};
    for (const e of this.panes.values()) {
      if (!e.proc) continue;
      const fg = e.localShell ? this.foreground(e) : '';
      if (fg && !SHELLS.test(fg)) out[e.id] = fg;
      else if (e.tui) out[e.id] = e.tui;
    }
    return out;
  }

  screenLines(entry) {
    const buf = entry.screen.buffer.active;
    const lines = [];
    for (let i = 0; i < entry.screen.rows; i++) lines.push(buf.getLine(buf.viewportY + i)?.translateToString(true) || '');
    return lines;
  }

  screenText(id, lines = 40) {
    const e = this.panes.get(id);
    if (!e) return '';
    const all = this.screenLines(e).map((l) => l.trimEnd());
    while (all.length && !all[all.length - 1]) all.pop();
    return all.slice(-lines).join('\n');
  }

  setStatus(entry, status) {
    if (entry.status === status) return;
    const prev = entry.status;
    entry.status = status;
    this.emit('status', entry.id, status, prev, Date.now() - entry.startedAt);
  }

  write(id, data) {
    const e = this.panes.get(id);
    if (!e?.proc) return;
    e.lastInput = Date.now();
    e.proc.write(data);
  }

  resize(id, cols, rows) {
    const e = this.panes.get(id);
    if (!e || cols < 2 || rows < 2 || (e.cols === cols && e.rows === rows)) return;
    e.resizedAt = Date.now();
    e.cols = cols;
    e.rows = rows;
    e.screen?.resize(cols, rows);
    try {
      e.proc?.resize(cols, rows);
    } catch {}
  }

  kill(id, signal) {
    const e = this.panes.get(id);
    if (e?.proc) {
      try {
        e.proc.kill(signal);
      } catch {}
    }
  }

  forget(id) {
    this.kill(id);
    this.panes.get(id)?.screen?.dispose();
    this.panes.delete(id);
  }

  // True when Claude runs in front of the pane: a Claude pane, or claude typed into a local shell.
  claudeInFront(id) {
    const e = this.panes.get(id);
    return !!e?.proc && this.screenDriven(e) === 'claude';
  }

  snapshot(id) {
    const e = this.panes.get(id);
    return e ? { buffer: e.buffer, status: e.status, alive: !!e.proc } : null;
  }

  statuses() {
    return Object.fromEntries([...this.panes.values()].map((e) => [e.id, { status: e.status, alive: !!e.proc, lastData: e.lastData }]));
  }

  // Last few readable lines of a pane, for overview cards and `agt list`.
  preview(id, lines = 4) {
    const e = this.panes.get(id);
    if (!e) return '';
    return this.screenLines(e)
      .map((l) => l.replace(/[\u2500-\u259f]+/g, ' ').replace(/\s+/g, ' ').trim())
      .filter((l) => l.length > 2)
      .slice(-lines)
      .join('\n');
  }

  killAll() {
    for (const id of this.panes.keys()) this.kill(id);
  }
}

module.exports = { PtyManager, stripAnsi };
