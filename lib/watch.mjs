// `crew watch`: the every-10-minutes job. No model unless there is real work:
//   0. owner commands from Slack (slack.commanders), answered in the thread
//   0b. lucid-dream messages for the owner into Slack, and his thread replies back (lucid_dream.relay)
//   1. dispatch, inside dispatch_hours only (plain checks first; the dev worker wakes only for a
//      ready issue or a review to fix)
//   2. refresh the pinned Slack board if any label changed; while the tick runs, every label, PR or
//      worker-phase change crew makes redraws it within seconds (lib/changed.mjs)
//   3. one Slack news line when something happened (the same line is not repeated within 6 hours)
//   4. stall watch (lib/stall.mjs): two hours of dispatch hours with no worker started marks the state
//      stalled, puts why at the top of the board, and sends one alert; a check failing on 3+ agent PRs
//      is flagged as a CI/infra failure
import { runDispatch } from "./dispatch.mjs";
import { syncBoard, postNews, dispatchNews, refreshCanvases } from "./slack.mjs";
import { readState, writeState } from "./brief.mjs";
import { logLine } from "./state.mjs";
import { inDispatchHours } from "./config.mjs";
import { runCommands } from "./commands.mjs";
import { updatingNow } from "./update.mjs";
import { relayLucid } from "./relay.mjs";
import { onBoardChange } from "./changed.mjs";
import { trackStall } from "./stall.mjs";
import { notifyOwner } from "./slack.mjs";

const REPEAT_MS = 6 * 3600_000;

export async function runWatch({ root, config, env = process.env, now = new Date(), dispatch = runDispatch, board = syncBoard, news = postNews, canvases = refreshCanvases, commands = runCommands, relay = relayLucid, alert = null, fetchImpl = globalThis.fetch, dryRun = false, liveMs = 3000 }) {
  // crew update is swapping the runner's code: start nothing on it (at most 5 minutes).
  if (updatingNow(env)) return { skipped: "crew is updating" };
  const out = { dispatch: null, board: null, news: null, commands: null, stall: null };
  const live = config.slack?.board && !dryRun
    ? onBoardChange(async () => {
      try { await board({ root, config, env, now: new Date(), fetchImpl }); } catch (e) { logLine(root, { action: "board", outcome: "error", detail: e.message }); }
    }, liveMs)
    : () => {};
  try {
    return await tick({ root, config, env, now, dispatch, board, news, canvases, commands, relay, alert, fetchImpl, dryRun, out });
  } finally {
    live();
  }
}

async function tick({ root, config, env, now, dispatch, board, news, canvases, commands, relay, alert, fetchImpl, dryRun, out }) {
  // Owner commands first: a dev batch can run for an hour, and a command should not wait behind it.
  if (config.slack && !dryRun && config.slack.commanders?.length) {
    try {
      out.commands = await commands({ root, config, env, fetchImpl, now });
    } catch (e) {
      out.commands = { ran: 0, error: e.message };
      logLine(root, { action: "slack-commands", outcome: "error", detail: e.message });
    }
  }

  // lucid-dream <-> Slack for the owner (opt-in). Also before dispatch, for the same reason as commands.
  if (config.lucid_dream?.relay && config.slack && !dryRun) {
    try {
      out.lucid = await relay({ root, config, env, fetchImpl, now });
    } catch (e) {
      out.lucid = { errors: [e.message] };
      logLine(root, { action: "lucid-relay", outcome: "error", detail: e.message });
    }
  }

  // The project's own canvases go before dispatch: a tick that starts dev workers waits on them for
  // up to an hour, and the canvases should not wait with it.
  if (config.slack?.canvases?.length && !dryRun) {
    try {
      out.canvases = await canvases({ root, config, env, now, fetchImpl });
    } catch (e) {
      out.canvases = [{ action: "error", why: e.message }];
      logLine(root, { action: "canvases", outcome: "error", detail: e.message });
    }
  }

  // Outside dispatch_hours only the board is refreshed: the dev worker leaves the subscription to
  // whatever else the machine runs at those times.
  // When runs start, refresh the board and say so at once: the batch itself can take an hour.
  // Always recorded (the stall watch needs to know a worker started); Slack only when configured.
  const onStart = !dryRun ? async (info) => {
    out.started = info;
    if (!config.slack) return;
    try { await board({ root, config, env, now, fetchImpl }); } catch (e) { logLine(root, { action: "board", outcome: "error", detail: e.message }); }
    const text = dispatchNews(info, config);
    if (text) await news({ config, text, env, fetchImpl });
  } : null;
  const inHours = inDispatchHours(config, now);
  out.dispatch = inHours
    ? await dispatch({ root, config, env, now, dryRun, onStart })
    : { action: "quiet", why: `outside dispatch_hours ${config.dispatch_hours.join(", ")}` };

  // Before the board, so the board it draws carries the stall banner.
  if (inHours && !dryRun) {
    const say = alert ?? (async (text, { mention = true } = {}) => (!config.slack ? { ok: false, why: "no slack channel" }
      : mention ? notifyOwner({ config, text, env, fetchImpl }) : news({ config: { ...config, slack: { ...config.slack, news: true } }, text, env, fetchImpl })));
    try {
      out.stall = await trackStall({ root, config, result: out.dispatch, started: out.started, now, alert: say });
      if (out.stall.stalled) logLine(root, { action: "stalled", idle_min: Math.round(out.stall.idleMs / 60_000), alerted: out.stall.alerted ?? null });
    } catch (e) {
      logLine(root, { action: "stall", outcome: "error", detail: e.message });
    }
  }

  if (config.slack && !dryRun) {
    try {
      out.board = await board({ root, config, env, now, fetchImpl });
    } catch (e) {
      out.board = { action: "error", why: e.message };
      logLine(root, { action: "board", outcome: "error", detail: e.message });
    }
    const text = dispatchNews(out.dispatch, config);
    if (text) {
      const state = readState(root);
      const last = state.lastNews;
      if (last?.text === text && now - Date.parse(last.at) < REPEAT_MS) out.news = { ok: false, why: "same news already sent" };
      else {
        out.news = await news({ config, text, env, fetchImpl });
        if (out.news.ok) writeState(root, { ...readState(root), lastNews: { text, at: now.toISOString() } });
      }
    }
  }
  return out;
}
