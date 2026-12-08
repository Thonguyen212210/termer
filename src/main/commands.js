// Turns a pane spec into the process to run: a local shell/agent, or the same over ssh
// (optionally inside a remote tmux session so it survives disconnects).
const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

// cd target for a remote shell: keep a leading ~ unquoted so the remote shell expands it.
function remoteDir(dir) {
  if (!dir || dir === '~') return '~';
  if (dir.startsWith('~/')) return '~/' + shq(dir.slice(2));
  return shq(dir);
}

const TAP_SETTINGS = JSON.stringify({ statusLine: { type: 'command', command: '~/.agentterm/bin/statusline-tap', padding: 0 } });

const MAIN_HINT =
  'You are running inside Termer, a terminal where every agent gets its own visible pane. ' +
  'When you start subagents or parallel work, or the user asks for a new window, pane or agent, do not use your built-in subagent/Task tool (the user cannot see it); instead run the shell command: ' +
  'agt spawn --title <short-title> -- "<complete, self-contained task prompt>". ' +
  'Run `agt list` to see every pane with its status and note. Subagents report back with `agt status done "<summary>"`. ' +
  'To supervise them: `agt wait` blocks until a subagent finishes a turn or needs input, `agt read <pane>` shows its screen, ' +
  'and `agt send <pane> "<message>"` types a reply or new instruction into it. ' +
  'To run a subagent on a server instead (it keeps working while this machine sleeps, next to the code there), add --host <name>; `agt hosts` lists the servers and their synced folders. ' +
  'Add --worktree to give a subagent its own git branch and folder, so parallel subagents never edit the same files. (agt lives at ~/.agentterm/bin/agt if it is not on PATH.)';

const SUB_HINT =
  'You are a subagent running in its own Termer pane, started by an orchestrator agent. ' +
  'When you finish, run the shell command: agt status done "<one-line summary of the result>". ' +
  'If you are blocked and need the user, run: agt status input "<question>".';

const WORKTREE_HINT =
  ' You work in your own git worktree on a branch of your own (see `git branch --show-current`), so other agents do not touch your files. ' +
  'Commit your work on that branch when done and name the branch in your `agt status done` summary.';

const NIGHT_SUB_HINT =
  ' NIGHT MODE IS ON (the user is away): decide every reversible choice yourself and log it with `agt log "<decision> — because <reason>"`. ' +
  'Never do one-way doors (deleting data you did not create, production deploys, force pushes, sending anything outside, spending money, touching secrets): ' +
  'log them as `agt log "NEEDS APPROVAL: ..."` and skip them. For questions only your leader can answer, run `agt status input "<question>"` and wait for its message.';

const subHint = (spec) => SUB_HINT + (spec.worktree ? WORKTREE_HINT : '') + (spec.nightmode ? NIGHT_SUB_HINT : '');

// --worktree: start the agent in its own git worktree (a sibling folder "<repo>-worktrees/<pane>"
// on branch "termer/<pane>"), created on first start and reused after that. Outside a git repo the
// agent runs where it is.
const worktreeCd = (spec) =>
  'if top=$(git rev-parse --show-toplevel 2>/dev/null); then ' +
  `wt="$(dirname "$top")/$(basename "$top")-worktrees/${spec.id}"; ` +
  `[ -d "$wt" ] || git -C "$top" worktree add -q -b "termer/${spec.id}" "$wt" >/dev/null 2>&1; ` +
  '[ -d "$wt" ] && cd "$wt"; fi; ';

function originalStatusline(profile) {
  const dir = (profile.env && profile.env.CLAUDE_CONFIG_DIR) || path.join(paths.home, '.claude');
  try {
    const cmd = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).statusLine?.command || '';
    if (!cmd.includes('statusline-tap')) return cmd;
    // Account is tracked globally: the user's own command was saved when tracking was enabled.
    return fs.readFileSync(path.join(paths.origStatusline, path.basename(dir)), 'utf8').trim();
  } catch {
    return '';
  }
}

// The agent's command line (as a shell string) for a spec.
function agentCommand(spec, profile, { remote }) {
  const parts = [profile.command];
  if (profile.args) parts.push(profile.args);
  if (profile.kind === 'claude') {
    // Remote taps only exist once helpers are installed on that host.
    if (!remote || remote.helpers) parts.push('--settings', shq(TAP_SETTINGS));
    // Only panes spawned by another agent are subagents; anything the user opens can delegate.
    if (profile.hints !== false) parts.push('--append-system-prompt', shq(spec.parentId ? subHint(spec) : MAIN_HINT));
    if (spec.sessionId) parts.push('--resume', shq(spec.sessionId));
  }
  let prompt = spec.prompt;
  // Non-Claude agents have no system-prompt flag: put the subagent rules in front of the task.
  if (prompt && profile.kind !== 'claude' && spec.parentId && profile.hints !== false) {
    prompt = `${subHint(spec)}\n\nYour task:\n${prompt}`;
  }
  if (prompt && !spec.promptSent) {
    const flag = profile.promptFlag ?? (profile.kind === 'claude' ? '' : profile.command === 'agy' ? '-i' : '');
    if (flag) parts.push(flag);
    parts.push(shq(prompt));
  }
  return parts.join(' ');
}

function paneEnv(spec, profile, ctx) {
  const env = {
    AGENTTERM_PANE: spec.id,
    AGENTTERM_PROJECT: ctx.project.id,
    AGENTTERM_PORT: String(ctx.port),
    AGENTTERM_TOKEN: ctx.token,
    ...(profile?.env || {}),
  };
  if (profile?.kind === 'claude') env.AGENTTERM_ORIG_STATUSLINE = ctx.remote ? '' : originalStatusline(profile);
  // Agent panes that got the agt hint on the command line (Claude panes; other agents' subagents, in
  // their prompt) are marked, so the SessionStart hook stays quiet. A lead agy pane gets it from the hook.
  if (spec.kind === 'agent' && profile?.hints !== false && (profile?.kind === 'claude' || (spec.parentId && spec.prompt))) env.AGENTTERM_HINTED = '1';
  return env;
}

function localEnv(extra) {
  const env = { ...process.env };
  // Never leak "you are inside Claude Code" markers, or the account of whatever launched the app,
  // into child agents: each profile chooses its own CLAUDE_CONFIG_DIR.
  for (const k of Object.keys(env)) {
    if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_') || k === 'CLAUDE_CONFIG_DIR' || k === 'ELECTRON_RUN_AS_NODE') delete env[k];
  }
  Object.assign(env, extra, { TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Termer' });
  env.PATH = `${paths.bin}:${env.PATH || '/usr/bin:/bin'}`;
  return env;
}

// Hosts added in Settings carry their own address, user and key; ~/.ssh/config hosts (and older
// custom hosts, whose alias is "user@address") are reached by alias.
function sshTarget(host) {
  if (host.fromConfig || !host.hostname) return host.alias;
  return host.user ? `${host.user}@${host.hostname}` : host.hostname;
}

const expandHome = (p) => (p.startsWith('~/') ? path.join(paths.home, p.slice(2)) : p);

function sshArgs(host, port, { tty = true, forward = true } = {}) {
  const args = [
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    '-o', 'ControlMaster=auto', '-o', `ControlPath=${paths.controlSockets}/%C`, '-o', 'ControlPersist=10m',
  ];
  if (tty) args.unshift('-t');
  if (forward && host.helpers) args.push('-o', 'ExitOnForwardFailure=no', '-R', `${port}:127.0.0.1:${port}`);
  if (host.port) args.push('-p', String(host.port));
  if (host.identityFile && !host.fromConfig) args.push('-i', expandHome(host.identityFile), '-o', 'IdentitiesOnly=yes');
  if (host.extraArgs) args.push(...host.extraArgs.split(/\s+/).filter(Boolean));
  args.push(sshTarget(host));
  return args;
}

// ctx: { project, host, profile, port, token }
function build(spec, ctx) {
  const { host, profile } = ctx;
  const isAgent = spec.kind === 'agent' && profile && profile.kind !== 'shell';
  const shell = process.env.SHELL || '/bin/zsh';

  if (!host) {
    const env = localEnv(paneEnv(spec, profile, { ...ctx, remote: null }));
    const cwd = fs.existsSync(spec.cwd || '') ? spec.cwd : paths.home;
    if (!isAgent) return { file: shell, args: ['-l'], env, cwd };
    return { file: shell, args: ['-l', '-i', '-c', (spec.worktree ? worktreeCd(spec) : '') + 'exec ' + agentCommand(spec, profile, { remote: null })], env, cwd };
  }

  const env = paneEnv(spec, profile, { ...ctx, remote: host });
  env.PATH = '$HOME/.agentterm/bin:$PATH';
  const exports = Object.entries(env).map(([k, v]) => (k === 'PATH' ? `export PATH="${v}"` : `export ${k}=${shq(v)}`)).join('; ');
  const inner = isAgent ? `exec "$SHELL" -lic ${shq((spec.worktree ? worktreeCd(spec) : '') + agentCommand(spec, profile, { remote: host }))}` : 'exec "$SHELL" -l';
  let remote = `${exports}; cd ${remoteDir(spec.cwd)} 2>/dev/null; ${inner}`;
  if (host.tmux) {
    const session = `at-${spec.id}`;
    // tmux keeps the session (and the agent) alive across disconnects; reattach on reconnect.
    remote = `if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ${session} ${shq(remote)} \\; set-option status-style bg=default,fg=colour244; else ${remote}; fi`;
  }
  return { file: 'ssh', args: [...sshArgs(host, ctx.port), remote], env: localEnv({}), cwd: paths.home };
}

module.exports = { build, sshArgs, sshTarget, shq };
