import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cancelledRuns, rerunCancelled, pingOwner, closeStaleDrafts, ownerAnswer, RERUNS_PER_HEAD } from "../lib/owner.mjs";
import { ciFindings } from "../lib/dispatch.mjs";
import { parseCommand } from "../lib/commands.mjs";
import { normalize } from "../lib/config.mjs";

const tmpRoot = () => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "crew-owner-"));
  fs.mkdirSync(path.join(r, ".crew"), { recursive: true });
  return r;
};
const config = normalize({ repo: "jk/proj", owner_login: "jk", slack: { channel: "C0123ABCD", commanders: ["U0123ABCD"] } });
const url = (id) => `https://github.com/jk/proj/actions/runs/${id}/job/9`;
const recorder = (answers = {}) => {
  const calls = [];
  const run = (cmd, args) => {
    const l = `${cmd} ${args.join(" ")}`;
    calls.push(l);
    for (const [k, v] of Object.entries(answers)) if (l.startsWith(k)) return { ok: true, stdout: typeof v === "string" ? v : JSON.stringify(v) };
    if (l.includes("/comments") || l.includes("/reviews")) return { ok: true, stdout: "[]" };
    return { ok: true, stdout: "" };
  };
  return { calls, run };
};

// claude-trading-agent #907: a concurrency group cancelled its only real CI run; crew ran a dev fix
// round on "CANCELLED" (which cannot re-run CI), marked it handled, and the PR sat for days.
const pr907 = {
  number: 907, title: "risk line", url: "https://github.com/jk/proj/pull/907", headRefName: "agent/883-risk", headRefOid: "h1", isDraft: false, mergeable: "MERGEABLE",
  statusCheckRollup: [
    { name: "tests", conclusion: "CANCELLED", detailsUrl: url(71) },
    { name: "rust", conclusion: "CANCELLED", detailsUrl: url(71) },
    { name: "telegram", conclusion: "SKIPPED", detailsUrl: url(86) },
    { name: "tests", conclusion: "SKIPPED", detailsUrl: url(68) },
  ],
};

test("cancelledRuns: the cancelled run ids, but nothing while a check failed or is still running", () => {
  assert.deepEqual(cancelledRuns(pr907), ["71"]);
  assert.deepEqual(cancelledRuns({ statusCheckRollup: [...pr907.statusCheckRollup, { name: "x", conclusion: "FAILURE", detailsUrl: url(5) }] }), []);
  assert.deepEqual(cancelledRuns({ statusCheckRollup: [...pr907.statusCheckRollup, { name: "x", conclusion: null, status: "IN_PROGRESS" }] }), []);
});

test("rerunCancelled: re-runs a cancelled run up to RERUNS_PER_HEAD times per head; then it is a dev finding", () => {
  const { calls, run } = recorder();
  const ledger = { days: {}, issues: { 883: { review_keys: [] } } };
  const root = tmpRoot();
  // While re-runs are left, CANCELLED is not a dev finding.
  assert.deepEqual(ciFindings(pr907, ledger.issues[883]), []);
  for (let i = 0; i < RERUNS_PER_HEAD + 1; i++) rerunCancelled({ config, ledger, run, root, open: [pr907] });
  assert.equal(calls.filter((c) => c === "gh run rerun 71 --repo jk/proj").length, RERUNS_PER_HEAD);
  assert.equal(ciFindings(pr907, ledger.issues[883]).length, 1);
  // A new head gets its own re-runs.
  rerunCancelled({ config, ledger, run, root, open: [{ ...pr907, headRefOid: "h2" }] });
  assert.equal(calls.filter((c) => c.startsWith("gh run rerun")).length, RERUNS_PER_HEAD + 1);
});

test("rerunCancelled leaves the owner's queue and busy issues alone", () => {
  const { calls, run } = recorder();
  rerunCancelled({ config, ledger: { issues: { 883: {} } }, run, root: tmpRoot(), open: [pr907], skip: new Set([883]) });
  assert.equal(calls.length, 0);
});

const green = { ...pr907, statusCheckRollup: [{ name: "tests", conclusion: "SUCCESS" }] };
const slackSpy = () => {
  const sent = [];
  const fetchImpl = async (u, o) => { sent.push(Object.fromEntries(new URLSearchParams(o.body))); return { ok: true, json: async () => ({ ok: true }) }; };
  return { sent, fetchImpl };
};
const env = { CREW_SLACK_TOKEN: "x" };

test("pingOwner: one ask for a green needs-jk PR, a reminder after a day, a new ask on a new head", async () => {
  const { run } = recorder();
  const { sent, fetchImpl } = slackSpy();
  const ledger = { issues: { 883: { review_keys: [] } } };
  const root = tmpRoot();
  const t0 = new Date("2026-12-03T04:00:00Z");
  const args = { config, ledger, run, root, ownerQueue: new Set([883]), env, fetchImpl };
  assert.deepEqual(await pingOwner({ ...args, open: [green], now: t0 }), [907]);
  assert.match(sent[0].text, /<@U0123ABCD>.*PR #907.*needs your yes or no.*crew yes 907.*crew no 907/s);
  assert.deepEqual(await pingOwner({ ...args, open: [green], now: new Date(t0.getTime() + 3600_000) }), []);
  assert.deepEqual(await pingOwner({ ...args, open: [green], now: new Date(t0.getTime() + 25 * 3600_000) }), [907]);
  assert.match(sent[1].text, /Reminder: /);
  assert.deepEqual(await pingOwner({ ...args, open: [{ ...green, headRefOid: "h9" }], now: new Date(t0.getTime() + 26 * 3600_000) }), [907]);
  assert.doesNotMatch(sent[2].text, /Reminder/);
});

test("pingOwner: no ask for a red, draft or not-waiting PR; a gate-reserved PR is asked", async () => {
  const { run } = recorder();
  const { sent, fetchImpl } = slackSpy();
  const ledger = { issues: { 883: { review_keys: [] } } };
  const args = { config, ledger, run, root: tmpRoot(), env, fetchImpl, now: new Date() };
  await pingOwner({ ...args, ownerQueue: new Set([883]), open: [pr907, { ...green, isDraft: true }] });
  await pingOwner({ ...args, ownerQueue: new Set(), open: [green] }); // waits for nobody
  assert.equal(sent.length, 0);
  const gate = recorder({ "gh api repos/jk/proj/issues/907/comments": [{ id: 1, user: { login: "jk" }, created_at: "2026-12-03T00:00:00Z", body: "pr-gate: HOLD never-auto-merge (money path)" }] });
  const cfg = { ...config, gate_comment_prefix: "pr-gate" };
  await pingOwner({ ...args, config: cfg, run: gate.run, ownerQueue: new Set(), open: [green] });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /PR gate reserved it/);
});

test("closeStaleDrafts: closes an agent draft idle 14+ days and blocks its issue; fresh, busy and non-draft stay", () => {
  const { calls, run } = recorder({ "gh issue view 1 --repo jk/proj --json state": { state: "OPEN" }, "gh issue view 5 --repo jk/proj --json state": { state: "CLOSED" } });
  const now = new Date("2026-12-03T00:00:00Z");
  const old = "2026-11-10T00:00:00Z";
  const ledger = { issues: { 1: { pr: 11 }, 2: { pr: 12 }, 3: { pr: 13 } } };
  const open = [
    { number: 11, headRefName: "agent/1-a", isDraft: true, updatedAt: old },
    { number: 12, headRefName: "agent/2-b", isDraft: true, updatedAt: "2026-11-30T00:00:00Z" },
    { number: 13, headRefName: "agent/3-c", isDraft: true, updatedAt: old },
    { number: 14, headRefName: "agent/4-d", isDraft: false, updatedAt: old },
    { number: 15, headRefName: "agent/5-e", isDraft: true, updatedAt: old }, // its issue is closed: PR closes, issue untouched
  ];
  const closed = closeStaleDrafts({ config, ledger, run, root: tmpRoot(), open, busy: new Set([3]), now });
  assert.deepEqual(closed, [11, 15]);
  assert.ok(!calls.some((c) => c.startsWith("gh issue edit 5")));
  assert.ok(!calls.some((c) => c.includes("--delete-branch")));
  assert.ok(calls.some((c) => c.startsWith("gh pr close 11 --repo jk/proj")));
  assert.ok(calls.some((c) => c.startsWith("gh issue edit 1 --repo jk/proj --add-label blocked")));
  assert.equal(ledger.issues[1].settled, "closed");
});

test("ownerAnswer yes: merges a green agent PR at its live head; refuses red, draft or changed-since-asked", () => {
  const view = { state: "OPEN", isDraft: false, headRefName: "agent/883-risk", headRefOid: "h1", mergeable: "MERGEABLE", statusCheckRollup: [{ conclusion: "SUCCESS" }] };
  const ok = recorder({ "gh pr view 907": view });
  const ledger = { issues: { 883: { pr: 907, owner_ping: { pr: 907, head: "h1", at: "x" } } } };
  assert.equal(ownerAnswer({ config, ledger, run: ok.run, root: tmpRoot(), pr: 907, answer: "yes" }).ok, true);
  assert.ok(ok.calls.includes("gh pr merge 907 --repo jk/proj --merge --delete-branch --match-head-commit h1"));
  for (const bad of [{ isDraft: true }, { statusCheckRollup: [{ conclusion: "FAILURE" }] }, { headRefOid: "h2" }, { headRefName: "feat/x" }]) {
    const r = recorder({ "gh pr view 907": { ...view, ...bad } });
    const res = ownerAnswer({ config, ledger: { issues: { 883: { pr: 907, owner_ping: { pr: 907, head: "h1" } } } }, run: r.run, root: tmpRoot(), pr: 907, answer: "yes" });
    assert.equal(res.ok, false);
    assert.ok(!r.calls.some((c) => c.startsWith("gh pr merge")));
  }
});

test("ownerAnswer no: closes the PR and blocks the issue for the PM", () => {
  const r = recorder({ "gh pr view 907": { state: "OPEN", headRefName: "agent/883-risk", headRefOid: "h1" } });
  const ledger = { issues: { 883: { pr: 907 } } };
  assert.equal(ownerAnswer({ config, ledger, run: r.run, root: tmpRoot(), pr: 907, answer: "no" }).ok, true);
  assert.ok(r.calls.some((c) => c.startsWith("gh pr close 907")));
  assert.ok(r.calls.some((c) => c.startsWith("gh issue edit 883 --repo jk/proj --add-label blocked")));
  assert.equal(ledger.issues[883].settled, "closed");
});

test("Slack: crew yes/no <pr> map to crew owner; anything else is refused", () => {
  assert.deepEqual(parseCommand("crew yes 907"), { argv: ["owner", "yes", "907"] });
  assert.deepEqual(parseCommand("<@U9> crew no #907"), { argv: ["owner", "no", "907"] });
  assert.ok(parseCommand("crew yes 907; rm -rf").error);
  assert.ok(parseCommand("crew yes").error);
});
