# crew

A Claude Code plugin that gives a repo a small AI team. Sessions open, do one job, and close; the
team's memory lives in files and GitHub, not in long-running chats.

| Who | What they do |
|---|---|
| **PM** (reads only) | Writes a daily brief in plain language plus a 5-line `STATUS.md`; a Sunday week in review; decides stuck PRs (go again, merge, or you) |
| **Dev** (headless) | Takes one `ready` GitHub issue, builds it in a throwaway worktree, commits locally, exits |
| **Dispatcher** (a plain script) | Decides if there is work, runs dev under hard caps, pushes `agent/*`, opens the PR |
| **Codex** | Reviews PRs; up to 3 automatic fix rounds (`caps.fix_rounds`), then one automatic rebuild that starts from the open findings; then the PM decides (`stuck: "pm"`) |
| **You** | Mark issues `ready`, merge PRs, make the calls the brief asks for |
| **Slack** (optional) | A pinned board per project (ready / doing / in review / blocked / waiting for you) plus short news lines; any bot, e.g. Grok, can read it |

Built for GitHub Free and a Claude subscription:

- **Runs on your own machines:** macOS launchd or Windows Task Scheduler, not GitHub Actions.
- **Bills your subscription, never an API key:** `ANTHROPIC_API_KEY` is always removed from agent
  runs.
- **Guards the default branch locally:** private repos on Free have no branch protection, so the
  guard lives on your machine.

## Install

```bash
claude plugin marketplace add jksim26/crew
claude plugin install crew@crew
```

The `crew` command is on the PATH inside Claude Code sessions. In a terminal or scheduler, run
`node <plugin-dir>/bin/crew` (Windows: `bin\crew.cmd`). Needs Node 20+, `gh`, `git` and `claude`.
There are no npm dependencies. On Windows, use the native `claude.exe`.

## Set up a project

```bash
crew init --roles trade,ops --protected "src/payments/*" --test-cmd "npm test"
echo ".crew/" >> .gitignore          # run state: ledger, lock, logs
crew doctor                           # read-only checks; exit 1 on any failure
crew queue labels                     # ready / doing / in-review / blocked / needs-jk
```

For scheduled runs, save a long-lived **subscription** token (not an API key) outside any repo:

```bash
claude setup-token      # prints a token starting sk-ant-oat, valid one year
crew token set          # hidden prompt (macOS dialog / Windows secure prompt); tests it with one tiny call
```

It lands in `~/.config/crew/secrets.json` (Windows: `%APPDATA%\crew\secrets.json`), readable only
by you. Costs crew prints (for example "≈$0.42 API-equiv.") are what the run would cost at API list
price; with this token they count against your plan's usage limits and nothing is billed per token.

## Daily use

| You want | Run |
|---|---|
| A brief now | `/crew:brief` in a session, or `crew brief` |
| The week in review | `crew brief --weekly` |
| Try a brief without touching the repo | `crew brief --weekly --dry-run --out /tmp/brief` |
| Something built | Open an issue, then label it `ready` yourself (only your label counts) |
| See what dev would take next | `crew queue next` |
| One dev run now | `crew dispatch` (or `--dry-run`) |
| Refresh the Slack board now | `crew board` |
| Name this machine | `crew machine set pc` |
| Keep dev away while you work | `crew lease on` … `crew lease off` |
| Close a session cleanly | `/crew:handoff` |
| Import an existing checklist | `crew queue import backlog.md --section "Queue" --dry-run` |
| See the Claude sessions open on this machine | `crew sessions` (or `crew workers` for both) |

**Sessions.** The plugin's hooks record every interactive Claude Code session opened in a crew repo
(crew's own headless runs are left out). Each one appears in `crew sessions` and on the Slack board
under **🧑‍💻 Sessions**, showing the machine, the folder, how long it has been open, when it was
last active, and how many files it has edited. A session drops off when it closes, or after
`session_quiet_min` (default 120) quiet minutes if it crashed. `crew sessions clear <id>|--all`
forgets one. Each machine sees only its own sessions.

## Schedule it

```bash
crew schedule install sync --at 06:30                     # fast-forward main before runners use it
crew schedule install brief --at 19:00
crew schedule install brief-weekly --at 18:00 --weekday 0
crew schedule install watch --every 10                     # dispatch when there is work + refresh the Slack board
crew schedule status
crew schedule remove watch
```

**Several workers at once:** set `"parallel": 5` (with a `"wip_cap"` at least that high). Each run
then starts up to that many `ready` issues together, each in its own worktree, with the day's budget
shared out between them.

**Overlap guard:** a new build waits while another open agent PR, or a running build, changes a
file it will change. An open PR holds its files until it merges or closes, so the waiting build
starts later from the merged branch, with no conflict round. A live interactive session also holds
the files it has edited (see `crew sessions`) until it closes, goes quiet for `session_quiet_min`
(default 120 minutes) or runs `crew sessions clear`. The files an issue will change come
from a `Writes: path/a.py, path/b.py` line in its body, or else from every path the body cites. An
issue that cites no path runs unguarded; a path cited only for reference also counts, so use `Writes:` to narrow it. `Depends on #12` (or `blocked by #12`) makes a build wait
until #12 is closed. Shared logs (`PROGRESS.md`, `LEARNINGS.md`, `crew-log/`, `wiki/log.md`) never
count as overlap; add more with `"overlap_exempt": ["docs/changelog.md", "notes/"]`. Commands the dev
worker may run beyond `test_cmd` (a compiler, a linter) go in `"allow_bash": ["cargo test", "cargo clippy"]`;
entries come from a fixed list of build/test tools and their build/test subcommands (`ALLOW_BASH_TOOLS` in
`lib/config.mjs`) and each is granted as that EXACT command, so write the flags you need into the entry
(`"cargo test --manifest-path rust/Cargo.toml"`). Package runners, `npm run` without a script name, and any flag
outside a short allowlist (`-q`, `--release`, `--check`, `--manifest-path <relative Cargo.toml>`, ...) are refused. A waiting
issue shows as skipped, with the PR or issue it waits for. On an issue labelled `research` (change with
`"analysis_labels"`), the dev worker also gets `run-py <script.py> [args]` to run its own Python analysis
scripts with the test command's interpreter (or `"analysis_python"`); `-m`, `-c` and scripts under
`trading/` are refused. That is a guard rail, not a sandbox. Every worker may hash files read-only
(`certutil -hashfile`, `Get-FileHash`, `sha256sum`, `git hash-object`), and each test run gets its own
pytest `--basetemp`.

`watch` is the usual way to run dev. Every 10 minutes it does the plain checks (lock, lease,
budget, WIP cap, queue). It wakes the model only when an issue is `ready` or a review needs a fix.
It refreshes the Slack board when a label changed and posts one news line when something happened;
while a tick runs, every label, PR or worker-phase change crew makes redraws the board within about
3 seconds, so a long dev batch no longer leaves it up to 10 minutes behind;
the same line is not repeated within 6 hours. `dispatch --at ...` still works for fixed times.

To keep the dev worker off the subscription while other jobs need it, set local-time windows:
`"dispatch_hours": ["14:00-19:45"]`. Outside them `watch` only refreshes the board.

**Stall watch:** a quiet crew is loud. When ticks inside dispatch hours start no dev worker (idle,
WIP cap, all slots full, the day's budget, a failed login) for `caps.stall_min` minutes (120), the
board opens with a STALLED banner and why (the PRs holding ready issues, issues out of attempts),
the tick line in `watch.log` says STALLED, and one alert @mentions the commanders in the channel. A
worker starting clears it with one all-clear line. Time outside dispatch hours does not count.
When the same CI check fails on `caps.ci_infra_prs` (3) or more open agent PRs, crew calls it a
CI/infra failure: the board flags it, the channel hears it once, and no fix round is spent on it.

- **macOS:** a launchd user agent in `~/Library/LaunchAgents`.
- **Windows:** a Task Scheduler task under `\crew\`, using S4U, Limited, `IgnoreNew` and an
  explicit execution limit.
- **Logs:** `.crew/logs/<job>.log`.
- **Preview first:** `--print` shows the file without installing it.

## Updates

Run `crew update setup` once on each machine. It makes a runner-only clone of crew
(`~/.local/share/crew/runtime`, Windows `%LOCALAPPDATA%\crew\runtime`) that nobody works in. It also
installs the Claude plugin from that clone, points every crew job at it, and adds an hourly `update`
job. From then on crew keeps itself current:

- **When:** only when no dev worker or dispatch is running on the machine.
- **Tested first:** the new `main` runs its own tests in a scratch copy before anything switches. A
  version that fails is skipped, with one Slack line; `crew update retry` tries it again.
- **Switch:** watch and dispatch pause for the few seconds it takes. If the switched copy doesn't
  start, crew rolls back on its own (`crew update rollback` does it by hand). The plugin follows.
- **Reporting:** one Slack line per change, for example `crew 0.8.21 → 0.8.22 on mac`.
- **Commands:** `crew update status` shows where things stand. `crew update off` / `on` sets the
  switch per machine. `crew doctor` warns when jobs or the plugin run from anywhere else.

Your working folder (for example `~/code/crew`) is never touched, so its branch never reaches the
runner.

## Self-review (optional)

`crew review` runs the project's own review routine, on the machine that holds the live files. Point
it at the routine and say which commands it may run:

```json
"review": { "routine": "docs/self-review.md", "bash": ["${root}/.venv/bin/python scripts/"] }
```

- **What it can touch:** it reads the code at `main` plus the main checkout's live, gitignored files,
  and writes only its own report.
- **What it opens:** `crew/review-<date>` as the plan PR, which never merges itself. Its proposals are
  filed as `needs-jk` issues.
- **When it runs:** schedule it weekly (`crew schedule install review --at 16:00 --weekday 0`) or run
  it whenever you want a fresh plan.

## Slack (optional)

GitHub labels stay the truth; Slack is the window. One free workspace can hold many projects, one
channel each.

1. Create a Slack app (api.slack.com/apps, "From scratch") with the bot scopes `chat:write`, `channels:history` (for Slack commands),
   `pins:read` and `pins:write`, and install it to your workspace.
2. Invite it to the project channel (`/invite @your-app`) and copy the channel ID (channel name,
   then the bottom of the About tab).
3. Add `"slack": {"channel": "C0123ABCD"}` to `.claude/crew.json`.
4. Save the bot token on each machine that runs jobs: `crew token set --slack` (hidden prompt).
5. `crew board` posts and pins the board; `watch` keeps it current. Briefs post a short version.

`"board": false` or `"news": false` turns either half off.

### A fresh board every morning

`"board_daily_at": "08:00"` (the runner machine's local time) posts the board fresh once a day, so
it sits near the bottom of the channel instead of a day's scroll up. The previous board is unpinned
and becomes one line linking to the new one. For the rest of the day the new board updates in place.

### Canvases (needs the `canvases:write` scope; add it, then reinstall the app)

On the free plan a channel has ONE canvas, so a project puts everything it wants there into one
canvas, built from **parts**: each part is a command's stdout or a repo file, with a divider between
them.

```json
"slack": {
  "channel": "C0123ABCD",
  "board_daily_at": "08:00",
  "canvases": [
    { "key": "live", "title": "Live", "channel": "C0123ABCD", "machine": "pc", "every_min": 10,
      "parts": [
        { "command": [".venv\\Scripts\\python.exe", "scripts/account_canvas.py"] },
        { "file": "wiki/system/roadmap.md" }
      ] }
  ]
}
```

- `watch` refreshes due canvases **before** dispatch, so a long dev batch never holds them up.
  Ticks come every 10 minutes, so `every_min` below 10 still means about every 10 minutes.
- A `file` part is read as **committed on the default branch** (`git show origin/main:<file>`,
  fetched first), never from local edits on the runner. YAML front matter is dropped, and a footer
  says to edit it by PR, because edits made in Slack are overwritten.
- A part that fails (non-zero exit, timeout after `timeout_sec` (default 120), or no output) shows
  its last good copy under a **Stale** line inside the canvas, while the other parts keep updating.
  One line goes to the project channel when a canvas starts failing, and one when it recovers.
- `channel` uses that channel's own canvas, which works on the free plan. Without `channel`, crew
  makes a standalone canvas tabbed in the project channel, which needs a paid plan. Crew only
  replaces a canvas it made itself.
- `machine` runs it only on that crew machine, for commands that need that machine's keys.
- `"command": [...]` instead of `parts` is a one-part shorthand. `crew canvas [--force]` refreshes now.
- `"canvas": true` puts the crew board itself in the channel canvas instead. It can't be combined
  with a `canvases` entry for the same channel.

## A new project in one command

Create the GitHub repo and the Slack channel (invite `@crew`), then on the central machine:

```bash
crew project add --repo owner/name --slack-channel C0123ABCD --roles ops
```

It does every remaining step:

1. Clones the repo next to the project you run it from, or into `--dir`.
2. Writes `.claude/crew.json`, copying machines, caps and Slack settings from that project.
3. Adds `.crew/` to `.gitignore` and pushes the setup commit.
4. Creates the labels and runs `crew doctor`.
5. Schedules sync, watch, brief and brief-weekly.
6. Pins the Slack board and says hello.

Re-running it is safe: steps that are already done are skipped.

**Windows without admin:** a job that Windows refuses to register as S4U falls back to a
"run while you are logged in" task, so no admin prompt is needed (`--logon auto`, the default).

## Commands from Slack

Add your Slack member ID (profile > ⋯ > Copy member ID) as a commander:

```json
"slack": { "channel": "C0123ABCD", "commanders": ["U0123ABCD"] }
```

The Slack app also needs the `channels:history` scope (reinstall it after adding the scope).

`crew watch` then reads `crew …` messages from commanders and replies in the thread:

- `crew help`
- `crew brief`, `crew brief weekly`
- `crew review`
- `crew board`
- `crew next`
- `crew doctor`
- `crew project add repo=owner/name channel=C0123 [dir=...] [roles=a,b]`

Only those commands run, each mapped to a fixed crew command line with no shell. Nothing from
Slack can label `ready`. A messenger bot that posts as you (for example Grok Bot's Slack app) can
drive the central machine this way without any open port or tunnel.

## Two machines: a central machine and helpers

```json
"machines": { "main": "pc", "helpers": ["mac"] }
```

Each machine names itself once with `crew machine set pc` (`main` is the central machine) (stored machine-locally, next to the
token). Then `crew queue labels` creates a `pc` and a `mac` label.

- **Unlabelled work** runs on the main machine.
- **An issue labelled `mac`** runs only on the Mac.
- **A machine with no name** takes no queued work, and `crew doctor` warns about it.

## What one `crew dispatch` run does

The loop is built to need you as little as possible. `needs-jk` is your only queue; crew leaves
an issue there alone until you relabel it (`in-review` resumes its PR, `ready` rebuilds it).

**Rolling workers (0.8.0).** The dispatch lock covers only planning, which takes seconds. Each job then
runs under its own worker file, `.crew/workers/<issue>.json`, which records the issue, kind, PR, phase,
start time and cost so far. Every `watch` tick tops up whatever slots are free (`parallel` minus running
workers), so a slow build never holds up the rest. See them with `crew workers`, or in the
**⚙️ Workers** section at the top of the Slack board. `crew stop` ends them all. A file left by a dead
process is cleaned up on the next tick, and so are the worktrees, temp folders and branches of runs
that died (a reboot, a crash), which can hold gigabytes of build output. Ledger writes from parallel workers merge, so they never
overwrite each other.

1. **Plain checks, with no model call:** the lock, your lease, the daily budget, and the queue.
   Agent PRs merged or closed are reconciled; a green, reviewed, unprotected PR is merged
   (`merge: "codex-clean"`), bound to the head it checked (`--match-head-commit`).
2. **Fix rounds first.** What counts as a finding on an agent PR since the last push:
   - Codex's findings (a P3 note is recorded and never starts a round);
   - the project's own PR gate (`gate_comment_prefix`, e.g. `"pr-gate"`): its effective
     `NOT merged` decision, with the P1/P2 lines of that head's reports (PRE-EXISTING, ADVISORY
     and CLOSED lines excluded). A gate that reserves the PR (`never-auto-merge`) leaves it in
     review for a session to merge; a block with nothing crew can act on puts the issue on `needs-jk`;
   - failing CI checks on the PR's head, and a draft crew itself opened because its run fell short
     (one repair round per head; a repaired draft is marked ready for review).
   Build attempts do not limit fix rounds. When `caps.fix_rounds` is used up, crew closes the PR and
   queues one fresh build (on a new `-r<n>` branch) whose prompt carries the unresolved findings;
   with no attempts left, the PM decides (`stuck: "pm"`, the default; `"owner"` sends it to
   `needs-jk` as before). crew runs the PM once on the PR, its diff and the open findings, and
   carries out its answer:
   - **again**: the PM's direction goes into the dev's next fix round; the PR gets
     `caps.fix_rounds` new rounds. At most `caps.pm_agains` (2) per issue.
   - **merge**: crew re-checks the live PR and merges it over the open findings. Never for a
     protected path, a `never-auto-merge` PR, a draft, a PR with checks not all green, or a PR
     with 100+ files; those go to `needs-jk`.
   - **owner**: `needs-jk` with the PM's question.
   Every decision is a `PM: ...` comment on the PR and a Slack news line. An issue that reaches
   `caps.pm_issue_budget_usd` ($30) goes to `needs-jk` with no PM run.
   **Note:** `stuck: "pm"` lets crew merge even when `merge` is `null`. Set `"stuck": "owner"` to
   keep every stuck PR for yourself.
3. **Conflict sync.** An agent PR that conflicts with the default branch is merged up to date.
   Conflicts only in `PROGRESS.md` / `LEARNINGS.md` are union-merged with no model; real conflicts
   get one model merge round. `caps.sync_rounds` (default 2) per PR, then `needs-jk`.
4. **New builds fill the slots left.** Fix rounds, merge rounds and new builds share one batch of
   `parallel` slots, so review work never starves the ready queue. Up to `parallel` `ready` issues (lowest `priority:N`, then oldest)
   whose `ready` label was applied by `owner_login`, within the WIP cap. PRs on `needs-jk` do not
   count toward WIP.
5. **Login check:** a canary call confirms the Claude login works.
6. **The dev run:** in a fresh worktree off `origin/<default>`:
   - Caps: `--max-turns`, `--max-budget-usd`, a wall-clock limit and an idle limit (SIGINT, then
     SIGTERM).
   - The agent can edit, test and `git commit`. It cannot push, run `gh`, use curl, or fetch the
     web.
   - A `pre-push` hook refuses anything outside `agent/*`.
7. **After the run, the dispatcher:**
   - appends the run's summary and lesson to `crew-log/<issue>.md` (one file per issue, so two PRs
     never conflict on it; the PM brief reads the newest of these files)
   - checks the diff against the protected paths
   - pushes the branch (never a force push) and opens the PR. It's a draft if a protected path
     changed (with `protected_draft`), the tests failed, the work is partial, or the run hit a cap.
   - comments `@codex review`
   - labels the issue `in-review`
8. **Crew's own failures** (git, gh, budget) before anything is published are retried
   automatically, up to `caps.infra_retries` (default 2) per issue, without using an attempt. Once a
   PR is open or commented, nothing is redone.
9. **Bookkeeping:** cost, attempts, rounds and carried findings go to `.crew/ledger.json`, and
   carry across restarts.

## Project config: `.claude/crew.json`

```json
{
  "repo": "owner/name",
  "owner_login": "your-github-login",
  "default_branch": "main",
  "agent_branch_prefix": "agent/",
  "protected_paths": ["src/payments/*"],
  "protected_paths_cmd": null,
  "test_cmd": "npm test",
  "wip_cap": 2,
  "caps": { "max_turns": 60, "max_budget_usd": 5, "wall_min": 40, "idle_min": 10,
            "issue_budget_usd": 15, "issue_attempts": 2, "fix_rounds": 3, "daily_budget_usd": 25,
            "pm_agains": 2, "pm_issue_budget_usd": 30, "stall_min": 120, "ci_infra_prs": 3 },
  "stuck": "pm",
  "brief": { "sources": ["docs/log.md"], "deliver": "pr" },
  "roles": ["trade", { "name": "ops", "memory": "docs/roles/ops.md" }],
  "slack": { "channel": "C0123ABCD", "board": true, "news": true },
  "machines": { "main": "pc", "helpers": ["mac"] }
}
```

- **Caps:** they must be positive. `0` is refused rather than read as "unlimited". Unknown keys are
  reported as typos.
- **`protected_paths`:** globs where `*` spans directories. **`protected_paths_cmd`** replaces
  them: it gets the changed files on stdin and prints the ones that are protected.
- **`brief.deliver`:**
  - `pr` opens a `crew/brief-<date>` PR
  - `local` writes the files only
  - `commit` pushes straight to the default branch
- **Role memory files:** the default is `docs/handoff/<role>.md`.
- **lucid-dream (optional):** `"lucid_dream": {"remember": true}` saves each dev run's lesson, and
  the decisions `/crew:handoff` records (`crew remember`), to a [lucid-dream](https://github.com/jksim26/lucid-dream)
  server's inbox. Off unless set; crew works the same without it. The address and token are
  machine-local: `LUCID_URL` (e.g. `http://pc:7878/mcp`) and `LUCID_TOKEN`, from the environment or
  crew's secrets file. A dead server never fails a run, and the dev worker never sees the token.
  `"lucid_dream": {"relay": true}` (needs `slack`) makes `crew watch` the owner's one channel: messages
  other agents leave for the owner's lucid-dream agent (the one `LUCID_TOKEN` belongs to; broadcasts
  to `all` are skipped) are posted to the Slack channel, one message each, and a reply written in
  that thread by a `slack.commanders` user is sent back to the writing agent with `send`. Replies
  are passed on as plain text, never run. Up to one watch interval (10 minutes) each way. A message
  is read from the server once, so crew keeps it in `.crew/state.json` until Slack has it; threads
  are followed for 7 days.
- **Per-machine commands:** `test_cmd` and `protected_paths_cmd` can be one string or a per-OS
  object. Use this when the command differs per machine, for example a Python venv:

  ```json
  "test_cmd": { "darwin": "${root}/.venv/bin/python -m pytest -q",
                "win32":  "${root}\\.venv\\Scripts\\python.exe -m pytest -q" }
  ```

  `${root}` is replaced by the project's main checkout. The dev worker runs in a throwaway
  worktree, which has none of the untracked files such as `.venv`.
- **`.env` is blocked:** the dev worker is always denied reading or editing `.env` files. This is
  enforced by its permissions, not just by instructions.

## Develop

```bash
npm test                         # node --test, no dependencies
claude plugin validate --strict .
```

Background: [docs/research/](docs/research/) covers how others run agent teams and what we copied.
[docs/plan.md](docs/plan.md) is the build plan. MIT licensed.
