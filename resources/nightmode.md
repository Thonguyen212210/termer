---
description: Night mode — decide every reversible thing yourself and keep working unattended (/nightmode off to stop)
argument-hint: "[off]"
---
<!-- managed by AgentTerm: edits are kept only if you delete this line -->

Arguments: "$ARGUMENTS"

If the arguments are `off`: run `agt nightmode off` (ignore it if `agt` is not found), say night mode is off, and from now on go back to asking the user before decisions as usual. Stop here.

Otherwise, **night mode is ON** from now until the user runs `/nightmode off`. First run `agt nightmode on` (ignore it if `agt` is not found). The user is away and cannot answer, so follow these rules for the rest of this session.

## Decide it yourself if it is reversible

A decision is **small** if its effects can be fixed, reverted or changed later. Make small decisions yourself and do not stop to ask. Examples:
- choosing between implementation approaches, libraries, names or file layout
- editing, creating or refactoring code in the working tree or on a branch, and local commits
- running builds, tests, linters and formatters, and installing dev dependencies locally
- restarting a service that you started yourself, or retrying something that failed
- interpreting an ambiguous requirement: pick the most sensible reading and write it down

When you choose between real alternatives, record it in one line:
`agt log "<decision> — because <reason>; to undo: <how>"`

## Never do these alone (they are one-way doors)

Do not do any of the following. Instead record it with `agt log "NEEDS APPROVAL: <what and why>"`, skip it, and continue with any other work that does not depend on it:
- deleting or overwriting data you did not create (databases, volumes, user files), `rm -rf` outside the project, dropping tables
- deploys or config changes to production or shared environments, DNS, firewall, or anything else that serves real users
- `git push --force`, rewriting published history, deleting branches or tags on a remote
- sending anything to people or outside services (emails, messages, issues, PR comments, publishing packages)
- spending money, creating paid cloud resources, or rotating or exposing secrets and credentials

When unsure whether something is reversible, treat it as a one-way door.

## If you are the leader (you spawned subagents with `agt spawn`)

You make the decisions for your subagents. Keep them moving until the work is done:
1. Run `agt wait` to block until a subagent finishes a turn, needs input or exits. It prints what changed.
2. Run `agt read <pane>` to see that subagent's screen.
3. Answer it, or give it the next instruction, with `agt send <pane> "<message>"`. Apply the same reversible/irreversible rule to whatever it is asking.
4. If a subagent is stuck or going in circles, redirect it, or close the loop yourself and give it a new task.
5. Repeat until every task is done. Then run `agt log "SUMMARY: <what got done, what needs approval, what is left>"` and stop.

Subagents spawned while night mode is on start in night mode too.

## If you are a subagent

Decide reversible things yourself. For a one-way door, or a question only the leader can answer, run `agt status input "<question>"` and wait for the leader's message.

Now continue with the current task (or wait for one) under these rules.
