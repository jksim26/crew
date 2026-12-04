// Owner-facing housekeeping on agent PRs, no model involved:
//   - CI runs that were cancelled (a concurrency group, a runner going away) are re-run by crew,
//     instead of a dev fix round that cannot re-run CI and leaves the PR stuck (claude-trading-agent #907)
//   - a green PR that waits for the owner (needs-jk, or the PR gate reserved it) gets one Slack ping,
//     with a daily reminder; the owner answers `crew yes <pr>` or `crew no <pr>` in the channel
//   - an agent draft nobody has touched in STALE_DRAFT_DAYS is closed and its issue goes to `blocked`
import { gh, ghJson } from "./gh.mjs";
import { setState } from "./queue.mjs";
import { logLine } from "./state.mjs";
import { notifyOwner } from "./slack.mjs";
import { issueFromBranch, reviewFeedback } from "./dispatch.mjs";

export const RERUNS_PER_HEAD = 2;
export const STALE_DRAFT_DAYS = 14;
export const PING_EVERY_MS = 24 * 3600_000;

const GREEN = ["SUCCESS", "SKIPPED", "NEUTRAL"];
const BAD = ["FAILURE", "TIMED_OUT", "ERROR", "STARTUP_FAILURE", "ACTION_REQUIRED"];
const status = (c) => c.conclusion ?? c.state;
const runIdOf = (c) => /\/actions\/runs\/(\d+)/.exec(String(c.detailsUrl ?? c.targetUrl ?? ""))?.[1] ?? null;

/** Workflow run ids to re-run: only when every finished check is green or cancelled and none is still running. */
export function cancelledRuns(p) {
  const checks = p.statusCheckRollup ?? [];
  if (checks.some((c) => BAD.includes(status(c)))) return []; // a real failure: the dev fix round handles it
  if (checks.some((c) => !status(c) || ["PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED"].includes(status(c)))) return [];
  return [...new Set(checks.filter((c) => status(c) === "CANCELLED").map(runIdOf).filter(Boolean))];
}

/** True while crew still has re-runs left for this head: a cancelled check is then not a dev finding. */
export const rerunsLeft = (p, e) => !(e?.ci_reruns && e.ci_reruns.head === p.headRefOid && e.ci_reruns.count >= RERUNS_PER_HEAD);

export function rerunCancelled({ config, ledger, run, root, open, skip = new Set() }) {
  const rerun = [];
  for (const p of open) {
    const n = issueFromBranch(p.headRefName, config.agent_branch_prefix);
    const e = n ? ledger.issues[n] : null;
    if (!e || skip.has(n) || !p.headRefOid) continue;
    const ids = cancelledRuns(p);
    if (!ids.length || !rerunsLeft(p, e)) continue;
    if (e.ci_reruns?.head !== p.headRefOid) e.ci_reruns = { head: p.headRefOid, count: 0 };
    e.ci_reruns.count++;
    for (const id of ids) {
      try {
        gh(run, ["run", "rerun", id, "--repo", config.repo]);
      } catch (err) {
        logLine(root, { action: "ci-rerun", issue: n, pr: p.number, run: id, outcome: "error", why: String(err.message).slice(0, 200) });
        continue;
      }
      logLine(root, { action: "ci-rerun", issue: n, pr: p.number, run: id, try: e.ci_reruns.count });
    }
    rerun.push(p.number);
  }
  return rerun;
}

/** Why a PR waits for the owner, or null. Only green, mergeable, non-draft PRs: the owner can answer yes. */
function waitsForOwner(config, p, e, ownerQueue, n, run) {
  if (p.isDraft || p.mergeable === "CONFLICTING") return null;
  const checks = p.statusCheckRollup ?? [];
  if (!checks.length || !checks.every((c) => GREEN.includes(status(c)))) return null;
  if (ownerQueue.has(n)) return "it is on your queue (needs-jk)";
  const fb = reviewFeedback(config, p.number, e.last_push_at, run);
  return fb.ownerOnly ? `the PR gate reserved it for you: ${String(fb.ownerOnly).replace(/\s+/g, " ").slice(0, 200)}` : null;
}

export async function pingOwner({ config, ledger, run, root, open, ownerQueue, now = new Date(), env = process.env, fetchImpl = globalThis.fetch }) {
  if (!config.slack?.channel) return [];
  const pinged = [];
  for (const p of open) {
    const n = issueFromBranch(p.headRefName, config.agent_branch_prefix);
    const e = n ? ledger.issues[n] : null;
    if (!e || !p.headRefOid) continue;
    const last = e.owner_ping;
    const again = last?.pr === p.number && last.head === p.headRefOid;
    if (again && now - new Date(last.at) < PING_EVERY_MS) continue;
    const why = waitsForOwner(config, p, e, ownerQueue, n, run);
    if (!why) continue;
    const text = `${again ? "Reminder: " : ""}<${p.url}|PR #${p.number}> needs your yes or no: ${p.title ?? `issue #${n}`}. Why you: ${why}. `
      + `Reply \`crew yes ${p.number}\` to merge it, or \`crew no ${p.number}\` to close it.`;
    const r = await notifyOwner({ config, text, env, fetchImpl });
    if (!r.ok) {
      logLine(root, { action: "owner-ping", issue: n, pr: p.number, outcome: "error", why: r.why });
      continue;
    }
    e.owner_ping = { pr: p.number, head: p.headRefOid, at: now.toISOString() };
    logLine(root, { action: "owner-ping", issue: n, pr: p.number, reminder: again });
    pinged.push(p.number);
  }
  return pinged;
}

export function closeStaleDrafts({ config, ledger, run, root, open, busy = new Set(), now = new Date() }) {
  const closed = [];
  const limit = STALE_DRAFT_DAYS * 24 * 3600_000;
  for (const p of open) {
    if (!p.isDraft || !p.updatedAt || now - new Date(p.updatedAt) < limit) continue;
    const n = issueFromBranch(p.headRefName, config.agent_branch_prefix);
    if (!n || busy.has(n)) continue;
    const days = Math.floor((now - new Date(p.updatedAt)) / (24 * 3600_000));
    gh(run, ["pr", "close", String(p.number), "--repo", config.repo, "--comment", `crew: this draft has had no activity for ${days} days. Closing it; issue #${n} goes to \`blocked\` for the PM to re-scope or relabel \`ready\`.`]);
    const e = ledger.issues[n];
    // Only an open issue whose current PR this is goes back to the queue (branches are never deleted).
    const issueOpen = ghJson(run, ["issue", "view", String(n), "--repo", config.repo, "--json", "state"])?.state === "OPEN";
    if (issueOpen && (!e || e.pr === p.number)) {
      setState(config, n, "blocked", { run, reason: `Draft PR #${p.number} sat idle for ${days} days, so crew closed it. Relabel \`ready\` to rebuild, or close this issue.` });
      if (e) e.settled = "closed";
    }
    logLine(root, { action: "stale-closed", issue: n, pr: p.number, days });
    closed.push(p.number);
  }
  return closed;
}

/** The owner's yes or no from Slack. Crew re-checks the live PR and does every GitHub action itself. */
export function ownerAnswer({ config, ledger, run, root, pr, answer }) {
  const repo = config.repo;
  const v = ghJson(run, ["pr", "view", String(pr), "--repo", repo, "--json", "state,isDraft,headRefName,headRefOid,statusCheckRollup,mergeable,isCrossRepository"]);
  if (!v || v.state !== "OPEN") return { ok: false, why: `PR #${pr} is not open` };
  const n = issueFromBranch(v.headRefName, config.agent_branch_prefix);
  if (!n || v.isCrossRepository) return { ok: false, why: `PR #${pr} is not a crew agent PR` };
  const e = ledger.issues[n];
  if (answer === "no") {
    gh(run, ["pr", "close", String(pr), "--repo", repo, "--comment", "crew: closed on the owner's no in Slack."]);
    setState(config, n, "blocked", { run, reason: `The owner said no to PR #${pr} in Slack, so crew closed it. Re-scope the issue, or close it.` });
    if (e && e.pr === Number(pr)) e.settled = "closed";
    if (e) e.owner_ping = null;
    logLine(root, { action: "owner-closed", issue: n, pr: Number(pr) });
    return { ok: true, why: `closed PR #${pr}; issue #${n} is blocked` };
  }
  const checks = v.statusCheckRollup ?? [];
  const stop = v.isDraft ? "it is a draft"
    : v.mergeable === "CONFLICTING" ? "it conflicts with the default branch"
    : !checks.length || !checks.every((c) => GREEN.includes(status(c))) ? "its checks are not all green"
    : e?.owner_ping?.pr === Number(pr) && e.owner_ping.head !== v.headRefOid ? "it changed since crew asked you; a new ask follows"
    : null;
  if (stop) return { ok: false, why: `did not merge PR #${pr}: ${stop}` };
  gh(run, ["pr", "comment", String(pr), "--repo", repo, "--body", "crew: merging on the owner's yes in Slack."]);
  gh(run, ["pr", "merge", String(pr), "--repo", repo, "--merge", "--delete-branch", "--match-head-commit", v.headRefOid]);
  if (e) e.owner_ping = null;
  logLine(root, { action: "owner-merged", issue: n, pr: Number(pr) });
  return { ok: true, why: `merged PR #${pr}` };
}
