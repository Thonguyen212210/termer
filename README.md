# Termer

A macOS terminal for working on VPSes over SSH and for running several coding agents side by side
(Claude Code, Antigravity `agy`, any CLI or API agent). Every agent, and every subagent it starts,
gets its own visible pane.

![Termer with a shell pane and an agy pane, each showing the background image](docs/panes.png)

## Highlights

- **Split panes** for local shells, SSH shells and agents, with drag-to-dock and layout presets.
- **Multi-agent work**: agents open subagents in new panes with `agt spawn`, and supervise them
  with `agt wait`, `agt read` and `agt send`. `/team <task>` splits a task across a team.
- **Live status** read from each pane's screen: working, ready or needs input. The border shows
  it at a glance, and port lights next to the name flicker with traffic.
- **SSH that holds up**: one shared connection per host, auto-reconnect, and tmux on the host so
  agents keep running when the network drops.
- **Quota** for every Claude account, plus any agent that reports with `agt quota`.
- **Night mode** for unattended work, with a log of every decision for the morning.
- **Folder sync** between the Mac and a host with rsync.
- **Appearance**: background color, text color and a background image in every pane.

## Install

Requirements: a Mac with Apple Silicon. Install the agents you want to run (`claude`, `agy`, …)
yourself; Termer runs them.

Build the DMG (see [Build the app](#build-the-app)), open it and drag **Termer** to Applications.
The app is not notarized, so macOS blocks the first launch: open **System Settings → Privacy &
Security** and click **Open Anyway**, or run `xattr -dr com.apple.quarantine /Applications/Termer.app`.

On first launch Termer installs its helpers into `~/.agentterm/bin`, adds a `SessionStart` hook to
each Claude account's `settings.json` (and to `~/.gemini/config/hooks.json` when agy is set up),
and installs the `/nightmode` and `/team` commands for Claude.

To run from source:

```
npm install      # also rebuilds node-pty for Electron
npm start
```

## Concepts

- **Project**: a tab with its own default host and directory and its own pane layout. It is saved
  in `~/.agentterm/state.json` and restored on launch.
- **Pane**: a local shell, an SSH shell or an agent. Panes are arranged as a split tree you control:
  split right or down, drag the gutters to resize (double-click a gutter to even it out), and drag
  a pane's header onto another pane to dock it (edges) or swap the two (center).
  You can also use the presets: Focus, Grid, Columns and Rows.
- **Hosts**: read from `~/.ssh/config` (Include is supported). Manage them in **Settings → Hosts**
  (⌘,, the **+** next to Hosts, or **Edit host…** in a host's menu):
  - Add a VPS with its address, user, port and SSH key; no `~/.ssh/config` entry needed.
    Passwords are never stored.
  - Give any host a name, notes (provider, plan, what runs there) and a default folder that new
    panes and projects on it start in. Notes show when you hover the host in the sidebar.
  - **Test connection** tries one ssh round trip without prompting; **Install helpers** sets up
    `agt` and quota on the host.

  Hosts from `~/.ssh/config` keep their connection details there; Settings shows them read-only.
  SSH reuses one connection per host (ControlMaster), sends keep-alives and reconnects with backoff.
  With **tmux** enabled on a host (the default), every remote pane runs in `tmux new -A -s at-<pane>`,
  so agents keep running if the network drops or you quit the app, and they reattach when you return.
- **Status**: every pane is mirrored in a headless terminal, so status comes from the screen as it
  is actually displayed:
  - `working` means output is flowing.
  - `ready` means the pane is quiet.
  - `needs input` means a permission, trust, y/n or password prompt is showing.
  - `exited` and `disconnected` mean the process or the connection ended.

  You get a desktop notification when an agent needs input or finishes a long run.

  The pane border fades softly while something runs: orange for Claude, blue for agy, green for a
  command. agy typed into a shell, also over ssh, counts as agy. An agy pane started by a Claude
  agent fades between blue and orange. When an agent needs input, the border blinks yellow: two
  quick flashes, then a pause.
- **Port lights**: three small lights next to each pane's name, like a switch port in a rack.
  **LNK** is the connection: green when up, blinking amber while it starts, red when ssh dropped,
  dark once the process exited. **RX** (green) flickers with output from the pane and **TX** (amber)
  with input to it: your keys, dropped paths, or `agt send` from another agent. A busy pane flickers
  hard; a quiet one stays dark.
- **Quit**: hold ⌘Q for a second to quit. While held, a "Hold ⌘Q to Quit" hint shows and the
  window fades out; let go and it fades back, so a stray ⌘Q doesn't close every pane.
  Termer ▸ Quit in the menu still quits at once.
- **Drop files**: drag files from Finder onto a pane to type their paths, shell-escaped, like
  Terminal.app.
- **Copy**: select with the mouse and press ⌘C. In TUIs that capture the mouse, such as Claude Code,
  hold ⌥ while you drag. Copies made inside remote tmux or by Claude Code over SSH reach the Mac
  clipboard through OSC 52. Termer never lets a remote program read the clipboard.

## Appearance

Open **Settings** with ⌘, (or ⚙ next to Quota).

<img src="docs/settings.png" alt="Settings with the Appearance section" width="420">

- **Theme**: **Same as macOS**, **Light** or **Dark**, whatever macOS is set to. Also in
  **View → Theme**.
- **Background** and **Text** set the terminal colors. **Default** uses the theme's colors.
- **Background image**: choose one image and every pane shows it whole behind its own terminal.
  **Image strength** and **Image blur** tune it so the text stays readable.
- Changes show as you make them; **Cancel** puts the old look back.
- The image is copied into `~/.agentterm`, so moving the original is fine. HEIC wallpapers are
  converted to JPEG.

## Folder sync

Each project can sync one folder on this Mac with one folder on a host. Use this when you write
code on the Mac and run it on the VPS, or the other way round. Click **⇅** next to the project in
the sidebar, or open **⋯ → Sync folders…**.

1. Choose the local folder, the host and the remote folder. The remote folder is created if it is missing.
2. Click one of the two buttons:
   - **↑ Push to host** copies the Mac folder to the host.
   - **↓ Pull from host** copies the host folder to the Mac.

   Once sync is set up, **↑** and **↓** also appear on the project row in the sidebar.

How it works:

- It uses `rsync` over the host's shared SSH connection, so only changed files are copied.
  It prefers Homebrew `rsync` 3.x and otherwise falls back to the macOS `/usr/bin/rsync`.
- **Skip** lists exclude patterns. The defaults are `.DS_Store`, `node_modules`, `.venv`,
  `__pycache__` and `.next`.
- **Never overwrite newer** is on by default. A file that is newer on the receiving side is kept.
- **Mirror** also deletes files that no longer exist on the source. It first runs a dry run,
  lists what would be deleted, and waits for you to confirm.
- The last result shows in the ⇅ tooltip. The config is saved with the project.

### Live sync

Click **Start live sync** at the top of the Sync window to keep both folders in sync all the
time. Each machine keeps a full copy on its own disk, so editing on the Mac and agents working on
the host are both as fast as local files; only the sync waits on the network. Changes usually reach
the other side within a second or two.

- It runs [Mutagen](https://mutagen.io) (`brew install mutagen-io/mutagen/mutagen`; the Sync
  window offers to install it). Termer runs its own Mutagen daemon (`~/.agentterm/mutagen`), which
  keeps syncing while Termer is closed. The first start installs Mutagen's small agent on the host.
- Hosts added in Settings work too: Termer gives the daemon an ssh config with their address, user
  and key (`~/.agentterm/ssh/config`), and it reuses the panes' ssh connections.
- Git folders (`.git`) are not synced; keep git on one side. **Skip** patterns apply.
- **⇅** in the sidebar turns green when in sync, amber while syncing or connecting, red on an error
  or conflict, grey when paused.
- A file changed on both sides before they synced is a **conflict**: the Sync window lists it with
  **Keep Mac version** and **Keep host version**.
- **Sync now** waits until both sides match; **Pause**, **Resume**, **Restart** (to apply changed
  folders or skip patterns) and **Stop live sync** control it.

## Multi-agent: `agt`

Every pane has `agt` on its PATH (`~/.agentterm/bin/agt`). It talks to the app, including from
remote panes, through an `ssh -R` tunnel.

```
agt spawn --title tests -- "Run the test suite and fix failures"   # opens a visible subagent pane
agt spawn --host yolth-vps --title build -- "Run the full build"    # the same, on a server
agt spawn --worktree --title api -- "Add the /users endpoint"      # own git branch and folder
agt hosts                                                          # servers + this project's synced folders
agt list                                                           # panes in this project + status
agt status done "all 214 tests pass"                               # badge + note on this pane
agt notify "deploy finished"
agt quota my-api "API agent" 5h=42@1767225600 day=10               # report quota from any agent
```

### Subagents on a server

`--host <name>` (an alias or name from `agt hosts`, or `local`) opens the subagent on that host
instead. It runs in tmux there, so it keeps working while the Mac sleeps or is offline, and it is
next to the code: when the parent works inside the project's synced folder (see
[Live sync](#live-sync)), the subagent starts in the same place in the host's copy, so its edits
reach the Mac within seconds. Otherwise it starts in the project folder on that host or the host's
default folder. The host needs the agent CLI installed and **Install helpers** done, so the
subagent can report back with `agt`; `agt spawn` warns when helpers are missing.

`--worktree` starts the subagent in its own git worktree: a sibling folder
`<repo>-worktrees/<pane>` on branch `termer/<pane>`, created on its first start. Parallel
subagents then never edit the same files; the subagent is asked to commit on its branch, and you
(or the lead) merge the branches. Worktrees are kept after the pane closes; remove them with
`git worktree remove`. Outside a git repository the subagent runs where it is. Live sync leaves
`.git` alone, so for worktrees on a server, clone the repository there.

Claude agents started in Termer are told about `agt` through `--append-system-prompt`.
Claude that you start yourself in a shell pane learns the same thing through a `SessionStart` hook
(`~/.agentterm/bin/termer-context`). Termer adds the hook to every Claude account on this Mac, and
**Install helpers** adds it on a host. agy gets the same hook in `~/.gemini/config/hooks.json`, so an
agy lead pane can spawn subagents too. The hook prints nothing outside Termer.
Main agents learn that they can delegate with `agt spawn`. Subagents learn to report back
with `agt status done`. Spawned subagents open next to their parent or their sibling subagents.

## Teams: `/team <task>`

Installed into every Claude account next to `/nightmode`. The agent you run it in becomes the
**leader** and does the following:

1. It plans 2 to 5 parallel roles, each owning separate files.
2. It spawns one teammate per role with `agt spawn`. The teammates open in panes around the leader.
3. It supervises them with `agt wait`, `agt read` and `agt send`, checks their work and integrates it.

To keep costs down, the leader mixes agents. Each role goes to a profile listed by `agt profiles`:
hard work goes to Claude, and well-specified mechanical work (boilerplate, tests, docs, research)
goes to `agy`. The leader reviews everything. Non-Claude teammates get the reporting rules
prepended to their brief. You can steer the split in the task, for example `/team … use agy for the tests`.
Each profile's `notes` field (in Settings) tells the leader what that profile is good for.

Combine it with night mode for unattended work: run `/nightmode` first, then `/team …`.
Outside Termer, the command falls back to Claude's built-in subagents.

## Night mode

Run `/nightmode` in any Claude pane. The command is installed into every Claude account
(`~/.claude`, `~/.claude-2`, and `~/.claude` on a VPS when you install helpers there).
You can also click **☾** in an agent pane's header (or **⋯ → Night mode on**); click it again to turn it off.

- The agent decides every **reversible** thing itself and records each choice with `agt log`.
- It **never** goes through a one-way door alone: deleting data it did not create, production
  deploys, force pushes, sending anything outside, spending money, or touching secrets.
  It logs these as `NEEDS APPROVAL` and skips them.
- A leader keeps its subagents moving with `agt wait`, `agt read <pane>` and `agt send <pane> "…"`.
  Subagents spawned under a night-mode leader start in night mode too.
- Panes in night mode have a purple border and a ☾ tag. Every pane, shell or agent, has a ☾ button.
  While working, the border fades between the agent color and purple; needs input still blinks yellow.
- To review what happened overnight, open **Night log…** from the project or pane menu.
  It lists the pending approvals first. `/nightmode off` turns night mode off.

```
agt read PANE [LINES]        # screen of another pane in this project (id or title)
agt send PANE "text"         # type text + Enter; agt send --raw PANE enter|esc|up|down|1…
agt wait [SECONDS]           # block until another pane finishes a turn / needs input / exits
agt log "message"            # append to the project's night log (agt log --show to read it)
agt nightmode on|off|status  # flag this pane and its subagents
```

## Quota

- **Claude Code**: panes are started with a statusline tap (`--settings`). The tap records the
  statusline JSON (5h and 7d rate limits with reset times, context %, cost and session id) and then
  runs your own statusline unchanged. Quota appears per account (`~/.claude`, `~/.claude-2`, …)
  after the first response. Context % and cost appear on each pane's header. The session id is
  used to `--resume` the pane after a restart.
- **Remote hosts**: open a host's **⋯** menu and choose **Install helpers**. This installs `agt` and
  the tap into `~/.agentterm` on the VPS. The app then polls quota over the shared SSH connection.
- **Other agents** (`agy`, your future API agent): call `agt quota …`, or write
  `~/.agentterm/quota/<key>.json`:
  ```json
  {"label":"API agent","windows":[{"name":"5h","used_percentage":42,"resets_at":1767225600}]}
  ```

## Agent profiles

Edit them in **Settings** (⚙ next to Quota). Each profile has these fields:

- `command`, `args`, `env` (for example `CLAUDE_CONFIG_DIR`) and `promptFlag`.
- `kind`: `"claude"` turns on the tap, the hints and resume. `"generic"` runs any CLI.

## Shortcuts

| | |
|---|---|
| ⌘T / ⇧⌘T | new pane / new agent |
| ⌘D / ⇧⌘D | split right / split down (shell in the same host + dir) |
| ⌘W | close pane |
| ⌘↩ | zoom pane |
| ⌘[ ⌘] | previous / next pane |
| ⇧⌘[ ⇧⌘] | previous / next project |
| ⌥⌘F / ⌥⌘G | layout: focus / grid |
| ⌘B | toggle sidebar |
| ⌘= / ⌘- | font size |
| ⌘K | clear pane |

## Build the app

```
npm run icon     # renders build/icon.svg -> build/icon.png + build/icon.icns
npm run dist     # dist/mac-arm64/Termer.app + dist/Termer-<version>-arm64.dmg
codesign --force --deep --sign - --identifier io.thonguyen.termer dist/mac-arm64/Termer.app
npx electron-builder --prepackaged dist/mac-arm64/Termer.app --mac dmg --arm64   # DMG from the signed app
```

If the project sits in an iCloud-synced folder (Documents, Desktop), codesign fails with "resource
fork, Finder information, or similar detritus not allowed". Copy the app out first and sign that copy:
`ditto --noextattr dist/mac-arm64/Termer.app "$TMPDIR/Termer.app"`, then run the last two commands on it.

There is no Apple Developer certificate, so the app is ad-hoc signed and not notarized. That is
enough on the machine that built it. On another Mac (Apple Silicon only), the first launch is
blocked: open **System Settings → Privacy & Security** and click **Open Anyway**, or run
`xattr -dr com.apple.quarantine /Applications/Termer.app`.

App data stays in `~/.agentterm` and the helper stays `agt`. These names are shared with the helpers
already installed on your hosts.

## Layout of the code

```
src/main/main.js      window, menu, IPC, pane lifecycle, agt API handlers
src/main/commands.js  pane spec -> local/ssh/tmux command line
src/main/ptys.js      node-pty processes + headless screen for status detection
src/main/quota.js     quota/session collection (local files + remote polling)
src/main/control.js   localhost HTTP endpoint used by agt
src/main/sync.js      project folder sync (rsync over the shared ssh connection)
src/renderer/         UI (xterm.js), layout.js = split tree
resources/            agt + statusline-tap (installed to ~/.agentterm/bin)
```

## Author

Nguyen Duy Phuc Tho · Yolth Technology
