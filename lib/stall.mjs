// Stall watch: a quiet crew must be loud. Every tick inside dispatch_hours that starts no dev worker
// (idle, the WIP cap, all slots full, the day's budget, a failed login, a held lock) adds its time to
// an idle clock; any tick that does work resets it. Once the clock passes STALL_MIN (two
// hours) the state is marked stalled, the board shows why at the top, and one alert goes to the
// project channel. claude-trading-agent, 5-8 Dec 2026: crew sat on "wip: 10 open agent PR(s) in
// flight, cap 10" and "idle: no eligible ready issue" for 2.5 days and every tick logged as success.
//
// CI/infra: when the same check fails on CI_INFRA_PRS (3) or more open agent PRs, it is the CI, not the
// agents' code (#1008: a stale Windows Rust cache failed every branch). Those PRs are shown as held by
// a CI/infra failure and the channel hears about it once. Reporting only: dispatch rules are unchanged.
import { readState, writeState } from "./brief.mjs";
import { withFileLock } from "./state.mjs";

/** Results that start no dev worker: time spent on them counts toward a stall. */
export const STALL_ACTIONS = new Set(["idle", "wip", "full", "budget", "canary-failed", "locked"]);
/** Results that say crew was told to stay away: they neither count nor reset the clock. */
export const NEUTRAL_ACTIONS = new Set(["lease", "updating", "quiet"]);
/** One tick never adds more than this, so the overnight gap outside dispatch_hours is not a stall. */
export const STEP_CAP_MS = 15 * 60_000;
/** Minutes of dispatch hours with no worker started before crew says it is stalled. */
export const STALL_MIN = 120;
/** A check failing on this many open agent PRs is a CI/infra failure. */
export const CI_INFRA_PRS = 3;
const BAD = new Set(["FAILURE", "TIMED_OUT", "ERROR"]);

/**
 * Checks failing on `min` or more PRs. Only the PR's own current-head rollup counts.
 * @returns {{check:string, prs:number[]}[]} biggest first
 */
export function ciInfraFailures(prs, min = 3) {
  const by = new Map();
  for (const p of prs) {
    const names = new Set((p.statusCheckRollup ?? []).filter((c) => BAD.has(c.conclusion ?? c.state)).map((c) => c.name ?? c.context).filter(Boolean));
    for (const n of names) by.set(n, [...(by.get(n) ?? []), p.number]);
  }
  return [...by].filter(([, list]) => list.length >= min).map(([check, list]) => ({ check, prs: list.sort((a, b) => a - b) }))
    .sort((a, b) => b.prs.length - a.prs.length || a.check.localeCompare(b.check));
}

/** Where a dispatch result says the queue is held: PRs that hold ready issues, issues out of attempts. */
export function blockersOf(r) {
  const waits = {};
  const maxed = new Set(r.maxed ?? []);
  for (const s of r.skipped ?? []) {
    const pr = /waits for PR #(\d+)/.exec(s.reason ?? "");
    if (pr) (waits[pr[1]] ??= []).push(s.number);
    if (/^attempts used/.test(s.reason ?? "")) maxed.add(s.number);
  }
  return { waits, maxed: [...maxed].sort((a, b) => a - b), prs: r.prs ?? [] };
}

/** Did this tick do work? true, false (a stall tick), or null (neutral). */
export function progressed(r, started) {
  if (started) return true;
  if (!r) return null;
  if (NEUTRAL_ACTIONS.has(r.action)) return null;
  if (r.action === "budget" && !r.issue) return false;
  return !STALL_ACTIONS.has(r.action);
}

const fmtDur = (ms) => {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`;
};
export { fmtDur };

/** One line of why: the last stall tick's own words. */
export const stallReason = (r) => `${r.action}${r.why ? `: ${r.why}` : r.action === "idle" ? ": no eligible ready issue" : ""}`;

/**
 * Update state.stall (and state.ciInfra) after one tick inside dispatch_hours.
 * `alert(text)` posts to the channel and resolves {ok}; it is called at most once per stall (and
 * once per new CI/infra failure), and again on a later tick only if the post failed.
 * @returns {{stalled:boolean, idleMs:number, alerted?:boolean, recovered?:boolean, ci?:object[]}}
 */
export async function trackStall({ root, config, result, started = null, now = new Date(), stallMin = STALL_MIN, alert = async () => ({ ok: false }) }) {
  const stallMs = stallMin * 60_000;
  const link = (n, kind = "issues") => `<https://github.com/${config.repo}/${kind === "pull" ? "pull" : "issues"}/${n}|#${n}>`;
  const ci = result?.ci ?? started?.ci;
  const step = progressed(result, started);

  // The read-modify-write is short and locked: the live board redraw reads this file too.
  const { cur, prevCi } = withFileLock(root, "stall", () => {
    const s = readState(root);
    const prev = s.stall ?? { idleMs: 0, lastAt: null };
    let next;
    if (step === true) next = { idleMs: 0, lastAt: now.toISOString(), lastWork: now.toISOString() };
    else if (step === null) next = { ...prev, lastAt: now.toISOString() };
    else {
      const add = prev.lastAt ? Math.min(Math.max(0, now - Date.parse(prev.lastAt)), STEP_CAP_MS) : 0;
      const idleMs = (prev.idleMs ?? 0) + add;
      const b = blockersOf(result);
      next = {
        ...prev, idleMs, lastAt: now.toISOString(), since: prev.since ?? prev.lastWork ?? now.toISOString(),
        reason: stallReason(result),
        waits: Object.keys(b.waits).length ? b.waits : prev.waits ?? {},
        maxed: b.maxed.length ? b.maxed : prev.maxed ?? [],
        prs: b.prs.length ? b.prs : prev.prs ?? [],
      };
      if (idleMs >= stallMs && !prev.stalled) next.stalled = now.toISOString();
    }
    const out = { ...s, stall: next };
    if (ci) out.ciInfra = { at: now.toISOString(), checks: ci, alerted: s.ciInfra?.alerted ?? [] };
    writeState(root, out);
    return { cur: { prev, next }, prevCi: s.ciInfra ?? null };
  });

  const res = { stalled: !!cur.next.stalled, idleMs: cur.next.idleMs ?? 0, ci: ci ?? prevCi?.checks ?? [] };
  const save = (patch) => withFileLock(root, "stall", () => {
    const s = readState(root);
    writeState(root, patch(s));
  });

  // Recovered: say so once, only if we had shouted.
  if (step === true && cur.prev.stalled && cur.prev.alertedAt) {
    const r = await alert(`✅ crew is moving again: a dev worker started after ${fmtDur(now - Date.parse(cur.prev.since ?? cur.prev.stalled))} stalled.`, { mention: false });
    res.recovered = !!r?.ok;
  }

  // One alert per stall; a failed post retries on the next tick.
  if (cur.next.stalled && !cur.next.alertedAt) {
    const r = await alert(stallAlert(config, cur.next, res.ci, now, link), { mention: true });
    if (r?.ok) {
      save((s) => ({ ...s, stall: { ...(s.stall ?? {}), alertedAt: now.toISOString() } }));
      res.alerted = true;
    } else res.alerted = false;
  }

  // A CI/infra failure is news on its own, once per check, even before a stall.
  if (ci) {
    const told = new Set(prevCi?.alerted ?? []);
    const fresh = ci.filter((c) => !told.has(c.check));
    const gone = [...told].filter((n) => !ci.some((c) => c.check === n));
    if (fresh.length) {
      const r = await alert(`🧱 CI/infra failure: ${fresh.map((c) => `\`${c.check}\` fails on ${c.prs.length} open agent PRs (${c.prs.slice(0, 8).map((n) => link(n, "pull")).join(", ")})`).join("; ")}. That is the CI, not the agents' code. Fix the runner or the workflow.`, { mention: true });
      if (r?.ok) for (const c of fresh) told.add(c.check);
    }
    for (const g of gone) told.delete(g);
    if (fresh.length || gone.length) save((s) => ({ ...s, ciInfra: { ...(s.ciInfra ?? {}), alerted: [...told] } }));
  }
  return res;
}

/** The one alert a stall sends: how long, the last reason, and what holds the queue. */
export function stallAlert(config, st, ci, now, link = (n) => `#${n}`) {
  const lines = [`🚨 *crew is stalled*: no dev worker has started for ${fmtDur(st.idleMs)} of dispatch hours (since ${localTime(st.since)}).`, `Last tick: ${st.reason}`];
  lines.push(...blockerLines(st, ci, link));
  lines.push("The board shows this at the top until a worker starts.");
  return lines.join("\n");
}

/** Board/alert lines for what holds the queue (Slack mrkdwn links via `link`). */
export function blockerLines(st, ci = [], link = (n) => `#${n}`) {
  const out = [];
  for (const c of ci ?? []) out.push(`• CI/infra: \`${c.check}\` fails on ${c.prs.length} agent PRs (${c.prs.slice(0, 8).map((n) => link(n, "pull")).join(", ")}${c.prs.length > 8 ? ", …" : ""}); not the agents' code`);
  const waits = Object.entries(st?.waits ?? {});
  if (waits.length) out.push(`• Ready issues waiting on open PRs: ${waits.slice(0, 6).map(([pr, iss]) => `${link(pr, "pull")} holds ${iss.map((n) => link(n)).join(", ")}`).join("; ")}`);
  if (st?.maxed?.length) out.push(`• Out of attempts (relabel to retry): ${st.maxed.slice(0, 10).map((n) => link(n)).join(", ")}`);
  if (st?.prs?.length && !waits.length) out.push(`• Open agent PRs at the WIP cap: ${st.prs.slice(0, 12).map((n) => link(n, "pull")).join(", ")}`);
  return out;
}

/** The banner the board shows above everything else, or [] when nothing is wrong. */
export function stallBanner(state, link) {
  const st = state?.stall;
  const ci = state?.ciInfra?.checks ?? [];
  if (!st?.stalled && !ci.length) return [];
  const out = [];
  if (st?.stalled) out.push(`🚨 *STALLED ${fmtDur(st.idleMs)}* · no dev worker started since ${localTime(st.since)} · ${st.reason ?? ""}`.trimEnd());
  else out.push("🧱 *CI/infra failure* · agent PRs cannot go green");
  out.push(...blockerLines(st?.stalled ? st : null, ci, link), "");
  return out;
}

/** "Mon 8 Dec 1:30 pm" in the machine's own time zone. */
export function localTime(iso) {
  if (!iso) return "?";
  const d = new Date(iso);
  const h = d.getHours() % 12 || 12;
  const day = d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }).replace(",", "");
  return `${day} ${h}:${String(d.getMinutes()).padStart(2, "0")} ${d.getHours() < 12 ? "am" : "pm"}`;
}
