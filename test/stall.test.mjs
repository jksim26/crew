import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalize } from "../lib/config.mjs";
import { runWatch } from "../lib/watch.mjs";
import { readState } from "../lib/brief.mjs";
import { renderBoard, renderBoardMarkdown, boardAlerts } from "../lib/slack.mjs";
import { ciInfraFailures, blockersOf, progressed, trackStall } from "../lib/stall.mjs";
import { ciFindings } from "../lib/dispatch.mjs";
import { stallNote } from "../lib/cli.mjs";

const config = normalize({ repo: "jk/proj", owner_login: "jk", slack: { channel: "C0123ABCD" } });
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "crew-stall-"));
const env = { CREW_SLACK_TOKEN: "xoxb-test" };
const at = (min) => new Date(Date.parse("2026-12-05T04:00:00Z") + min * 60_000);

// The 5-8 Dec 2026 jam: WIP cap full, ready issues held by open PRs or out of attempts.
const wip = { action: "wip", why: "10 open agent PR(s) in flight, cap 10", prs: [949, 978, 990], maxed: [802, 899] };
const idle = { action: "idle", skipped: [
  { number: 982, reason: "waits for PR #978 (both change scripts/pr_gate.py)" },
  { number: 979, reason: "waits for PR #978 (both change scripts/pr_gate.py)" },
  { number: 1004, reason: "waits for PR #949 (both change trading/routines/crisp-deepread.md)" },
  { number: 802, reason: "attempts used (2/2)" },
] };

function harness(root, dispatchFor) {
  const alerts = [];
  const boards = [];
  return {
    alerts, boards,
    tick: (min, extra = {}) => runWatch({
      root, config, env, now: at(min), liveMs: 0,
      dispatch: dispatchFor(min),
      board: async ({ root: r, now }) => { boards.push(renderBoard(config, {}, now, [], [], boardAlerts(readState(r)))); return { action: "updated" }; },
      news: async () => ({ ok: true }),
      alert: async (text, opts) => (alerts.push({ text, ...opts }), { ok: true }),
      ...extra,
    }),
  };
}

test("stall: two hours of dispatch hours with no worker started flags the board and sends one alert", async () => {
  const root = tmpRoot();
  const h = harness(root, (min) => async () => (min % 20 ? wip : idle));
  // A worker starts at 0, then every 10-minute tick finds nothing to start.
  await h.tick(0, { dispatch: async ({ onStart }) => { await onStart({ action: "started", issues: [1] }); return { action: "built", issue: 1 }; } });
  for (let m = 10; m < 120; m += 10) {
    const r = await h.tick(m);
    assert.equal(r.stall.stalled, false, `not stalled at ${m} min`);
  }
  assert.equal(h.alerts.length, 0);
  assert.doesNotMatch(h.boards.at(-1), /STALLED/);

  const r = await h.tick(120);
  assert.equal(r.stall.stalled, true);
  assert.equal(r.stall.alerted, true);
  assert.equal(h.alerts.length, 1, "one alert");
  assert.equal(h.alerts[0].mention, true);
  assert.match(h.alerts[0].text, /crew is stalled.*2h00m/);
  assert.match(h.alerts[0].text, /pull\/978\|#978> holds .*#982.*#979/);
  assert.match(h.alerts[0].text, /Out of attempts.*#802/);
  // The board drawn on that same tick opens with the stall, above the workers.
  const lines = h.boards.at(-1).split("\n");
  assert.match(lines[3], /^🚨 \*STALLED 2h00m\* · no dev worker started since/);
  assert.ok(h.boards.at(-1).indexOf("STALLED") < h.boards.at(-1).indexOf("Workers"));
  assert.match(stallNote(r.stall), /STALLED 120 min with no worker started \(alert sent\)/);
  const logged = fs.readFileSync(path.join(root, ".crew", "dispatch.log"), "utf8");
  assert.match(logged, /"action":"stalled","idle_min":120,"alerted":true/);

  // Still stalled: the board keeps saying so, the channel hears nothing more.
  for (let m = 130; m <= 300; m += 10) await h.tick(m);
  assert.equal(h.alerts.length, 1);
  assert.match(h.boards.at(-1), /STALLED 5h00m/);

  // A worker starts: one all-clear line (no @mention), and the banner is gone.
  await h.tick(310, { dispatch: async ({ onStart }) => { await onStart({ action: "started", issues: [2] }); return { action: "built", issue: 2 }; } });
  assert.equal(h.alerts.length, 2);
  assert.equal(h.alerts[1].mention, false);
  assert.match(h.alerts[1].text, /moving again/);
  assert.doesNotMatch(h.boards.at(-1), /STALLED/);
  assert.equal(readState(root).stall.idleMs, 0);
});

test("stall: time outside dispatch_hours, a lease, or a long gap between ticks does not count", async () => {
  const root = tmpRoot();
  const cfg = { ...config, dispatch_hours: ["04:00-01:30"] };
  const alerts = [];
  const tick = (now, d = async () => wip) => runWatch({ root, config: cfg, env, now, liveMs: 0, dispatch: d, board: async () => ({ action: "skipped" }), news: async () => ({ ok: true }), alert: async (t) => (alerts.push(t), { ok: true }) });
  const local = (h, m, day = 5) => new Date(2026, 11, day, h, m);
  await tick(local(0, 0)); // 12:00 am, inside hours
  await tick(local(1, 20));
  // 1:30-4:00 am is outside hours: those ticks are quiet and add nothing.
  const quiet = await tick(local(2, 0));
  assert.equal(quiet.dispatch.action, "quiet");
  assert.equal(quiet.stall, null);
  const r = await tick(local(4, 0));
  assert.ok(r.stall.idleMs <= 30 * 60_000, `only the step cap counts across the gap, got ${r.stall.idleMs}`);
  // A lease is neutral too.
  await tick(local(4, 10), async () => ({ action: "lease", why: "an interactive session holds .crew/lease" }));
  assert.equal(readState(root).stall.idleMs, r.stall.idleMs);
  assert.equal(alerts.length, 0);
});

test("stall: a failed alert is retried on the next tick, then not again", async () => {
  const root = tmpRoot();
  let ok = false;
  const sent = [];
  const alert = async (t) => (sent.push(t), { ok });
  const cfg = { ...config, caps: { ...config.caps, stall_min: 30 } };
  for (const m of [0, 10, 20]) await trackStall({ root, config: cfg, result: wip, now: at(m), alert });
  const r1 = await trackStall({ root, config: cfg, result: wip, now: at(30), alert });
  assert.equal(r1.stalled, true);
  assert.equal(r1.alerted, false);
  ok = true;
  const r2 = await trackStall({ root, config: cfg, result: wip, now: at(40), alert });
  assert.equal(r2.alerted, true);
  await trackStall({ root, config: cfg, result: wip, now: at(50), alert });
  assert.equal(sent.length, 2);
});

test("stall: which results count", () => {
  assert.equal(progressed({ action: "idle" }), false);
  assert.equal(progressed({ action: "wip" }), false);
  assert.equal(progressed({ action: "full" }), false);
  assert.equal(progressed({ action: "budget", why: "spent $25 of $25 today" }), false);
  assert.equal(progressed({ action: "canary-failed" }), false);
  assert.equal(progressed({ action: "lease" }), null);
  assert.equal(progressed({ action: "built", issue: 1 }), true);
  assert.equal(progressed({ action: "batch", results: [] }), true);
  assert.equal(progressed({ action: "idle" }, { action: "started" }), true);
  assert.deepEqual(blockersOf(idle), { waits: { 978: [982, 979], 949: [1004] }, maxed: [802], prs: [] });
});

test("CI/infra: a check failing on 3+ agent PRs is flagged, starts no fix rounds, and is announced once", async () => {
  const fail = (name) => ({ name, conclusion: "FAILURE" });
  const pass = (name) => ({ name, conclusion: "SUCCESS" });
  const prs = [
    { number: 990, headRefOid: "a", statusCheckRollup: [fail("rust (windows-latest)"), pass("tests")] },
    { number: 991, headRefOid: "b", statusCheckRollup: [fail("rust (windows-latest)"), fail("tests")] },
    { number: 992, headRefOid: "c", statusCheckRollup: [fail("rust (windows-latest)")] },
    { number: 993, headRefOid: "d", statusCheckRollup: [pass("rust (windows-latest)")] },
  ];
  const ci = ciInfraFailures(prs, 3);
  assert.deepEqual(ci, [{ check: "rust (windows-latest)", prs: [990, 991, 992] }]);
  const infra = new Set(ci.map((c) => c.check));
  assert.deepEqual(ciFindings(prs[0], null, infra), [], "only the infra check failed: no fix round");
  assert.match(ciFindings(prs[1], null, infra)[0].body, /: tests\./, "its own failing check still gets a fix round");
  assert.equal(ciFindings(prs[0]).length, 1, "without the infra set, unchanged");

  const root = tmpRoot();
  const sent = [];
  const alert = async (t) => (sent.push(t), { ok: true });
  await trackStall({ root, config, result: { ...wip, ci }, now: at(0), alert });
  await trackStall({ root, config, result: { ...wip, ci }, now: at(10), alert });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /CI\/infra failure: `rust \(windows-latest\)` fails on 3 open agent PRs/);
  // The board shows it even before a stall.
  const board = renderBoard(config, {}, at(10), [], [], boardAlerts(readState(root)));
  assert.match(board.split("\n")[3], /CI\/infra failure/);
  assert.match(board, /`rust \(windows-latest\)` fails on 3 agent PRs/);
  assert.match(renderBoardMarkdown(config, {}, at(10), [], [], boardAlerts(readState(root))), /## 🧱 CI\/infra failure/);
  // Fixed: the flag clears; if it breaks again, the channel hears again.
  await trackStall({ root, config, result: { ...wip, ci: [] }, now: at(20), alert });
  assert.equal(boardAlerts(readState(root)), null);
  await trackStall({ root, config, result: { ...wip, ci }, now: at(30), alert });
  assert.equal(sent.length, 2);
});
