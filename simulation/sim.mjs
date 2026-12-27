// One simulated world: a database, several workers racing on it, a fake Instagram and people who comment.
// The seed fixes who does what and which faults are drawn. Thread timing is real, so runs are not bit-for-bit repeatable.
import pg from "pg";
import { performance } from "node:perf_hooks";
import { Engine, ingest, MIN, HOUR, TEXT, UNREPORTED } from "./engine.mjs";
import { audit } from "./audit.mjs";

const SPEED = 300; // simulated ms per real ms
class Crash extends Error {}
export function rng(a) {
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// Real windows are 7 days and 24 hours. They are shortened together so a run takes seconds.
export const BASE = {
  firstWindow: 3 * HOUR, replyWindow: HOUR, wait: 40 * MIN, deadlineGrace: MIN, echoWait: 2 * MIN,
  supersedeCancels: true, answerCancelsRetry: true, recheckRun: true, recheckPending: true, claimLocksContact: true,
};
export const DESIGNS = {
  submitted: { ...BASE, match: "exact", publicExpiry: 3 * HOUR, publicLimit: "account", once: "any", paceLookups: false, settleHeld: true },
  revised: { ...BASE, match: "loose", publicExpiry: 5 * MIN, publicLimit: "own", once: "reached", paceLookups: true, settleHeld: true },
};
DESIGNS.sideReply = { ...DESIGNS.revised, publicSide: true, publicExpiry: HOUR };
// sideReply plus the two fixes its own test runs asked for.
DESIGNS.final = { ...DESIGNS.sideReply, recheckStep: true, bindChecksStop: true };
// final plus the fixes from Gemini's code review.
DESIGNS.reviewed = { ...DESIGNS.final, echoWindow: true, stopCoversPublic: true, lastAttemptDecides: true, rotatePosts: true, crossOff: true, reportWait: 5 * MIN };
const NONE = { late: 0, crash: 0, lost: 0, never: 0, echoLoss: 0, echoSlow: 0, dup: 0.1, rate: 0, reject: 0, lookupFail: 0, noId: 0, rewrite: false, publicBlock: 0, outage: 0, slow: 0 };
export const FAULTS = {
  calm: NONE,
  crashes: { ...NONE, crash: 0.12, slow: 0.02 },
  lostReplies: { ...NONE, late: 0.03, lost: 0.15, never: 0.05, echoSlow: 0.3, lookupFail: 0.3 },
  noEchoes: { ...NONE, lost: 0.15, echoLoss: 0.6, lookupFail: 0.3 },
  linkRewrite: { ...NONE, lost: 0.2, crash: 0.05, rewrite: true },
  publicBlocked: { ...NONE, publicBlock: 50 * MIN },
  rateLimits: { ...NONE, rate: 0.12 },
  missingIds: { ...NONE, noId: 0.5, lost: 0.05, crash: 0.03, never: 0.03 },
  tokenOutage: { ...NONE, outage: 35 * MIN },
  // Instagram says "sent" and gives us an ID, but the DM never shows up anywhere. Some reports get lost too.
  ghosts: { ...NONE, ghost: 0.1, echoLoss: 0.15, crash: 0.03, lookupFail: 0.3 },
  // The owner also writes to people by hand, so Instagram reports DMs we never sent.
  byHand: { ...NONE, byHand: 0.6, echoLoss: 0.1, lost: 0.1 },
  switching: { ...NONE, rate: 0.3, plans: ["switches", "switches", "stopRace", "fixes"] },
  everything: { late: 0.03, crash: 0.08, lost: 0.08, never: 0.03, echoLoss: 0.15, echoSlow: 0.2, dup: 0.3, rate: 0.05, reject: 0.03, lookupFail: 0.3, noId: 0.15, rewrite: true, publicBlock: 10 * MIN, outage: 8 * MIN, slow: 0.02, byHand: 0.2 },
};

export async function simulate({ url, seed, cfg, fault, people = 25 }) {
  const R = rng(seed), f = FAULTS[fault], t0 = performance.now();
  const now = () => 1_000_000_000 + Math.floor((performance.now() - t0) * SPEED);
  const real = (ms) => new Promise((r) => setTimeout(r, ms));
  const between = (a, b) => a + R() * (b - a);
  const E = new Engine(cfg, now), start = now();
  const clients = [], bad = [], stats = { crashes: 0, deadlocks: 0, uniqueErrors: 0, lookups: 0, lookup429: 0 };
  const flag = (rule, detail) => bad.push({ rule, detail });
  const connect = async () => { const c = new pg.Client({ connectionString: url }); await c.connect(); clients.push(c); return c; };

  const db = await connect(), ingressConns = [await connect(), await connect()];
  await db.query("INSERT INTO account_limits (account_id) VALUES (1)");
  await db.query("INSERT INTO automations VALUES (1,1,'pricing',10),(2,1,'guide',5)");

  let timers = 0, seq = 0, stopped = false;
  const later = (ms, fn) => { timers++; setTimeout(async () => { try { await fn(); } catch (e) { flag("harness error", e.message); } finally { timers--; } }, Math.max(0, ms) / SPEED); };
  const webhook = (ev, delay) => {
    const send = () => ingest(ingressConns[seq++ % 2], now(), ev);
    later(delay, send);
    while (R() < f.dup) later(delay + between(0, 90_000), send);
  };

  /* ---- people ---- */
  const users = new Map();
  const say = (u, text, delay) => later(delay, () => {
    const at = now(), id = "msg" + ++seq;
    u.said.push({ at, text }); u.lastInbound = at;
    webhook({ account: 1, kind: "message", id, user: u.id, payload: { text }, at }, R() < f.late ? between(MIN, 10 * MIN) : between(200, 6000));
  });
  const comment = (u, word, post, at) => later(at, () => {
    const id = "c" + ++seq, t = now(), hide = R() < f.noId;
    comments.set(id, { user: u, at: t, post, word, hide }); if (hide) u.hidden = true;
    webhook({ account: 1, kind: "comment", id, user: hide ? null : u.id, payload: { text: `${word}, please!`, post }, at: t }, between(200, 5000));
  });
  const comments = new Map(), PLANS = ["valid", "valid", "valid", "fast", "fixes", "fixes", "double", "silent", "stops", "stopRace", "threeBad", "chatty"];
  for (let i = 0; i < people; i++) {
    const u = { id: "u" + i, plan: (f.plans ?? PLANS)[Math.floor(R() * (f.plans ?? PLANS).length)], said: [], asks: [], links: [], retries: 0, lastInbound: 0 };
    users.set(u.id, u);
    const at = between(0, 5 * MIN), post = "p" + (1 + Math.floor(R() * 3));
    comment(u, "Pricing", post, at);
    if (R() < 0.15) comment(u, "pricing", post, at + between(0, 3000));               // two comments at once
    if (R() < 0.25) comment(u, "Guide", "p" + (1 + Math.floor(R() * 3)), at + between(0, 25 * MIN)); // another automation
    if (R() < 0.1) comment(u, "pricing", post, at + between(20 * MIN, 70 * MIN));     // same post, much later
  }
  const react = (u, kind) => {
    const mail = `it's ${u.id}@example.com`;
    if (kind === "dm") return;
    if (kind === "retry") { u.retries++; if (u.plan === "threeBad") say(u, "still no", between(2000, 30_000)); return; }
    if (u.plan === "valid") say(u, mail, between(5000, 20 * MIN));
    if (u.plan === "fast") say(u, mail, between(0, 300));
    if (u.plan === "fixes") { const d = between(2000, 5 * MIN); say(u, "sure, one sec", d); say(u, mail, d + between(500, 15_000)); }
    if (u.plan === "double") { const d = between(2000, 5 * MIN); say(u, mail, d); say(u, mail, d + between(0, 1500)); }
    if (u.plan === "stops") say(u, "STOP", between(1000, 5 * MIN));
    if (u.plan === "stopRace") { const d = between(2000, 5 * MIN); say(u, mail, d); say(u, "stop", d + between(0, 20_000)); }
    if (u.plan === "threeBad") say(u, "no idea", between(2000, 30_000));
    if (u.plan === "switches") {
      if (u.asks.length > 1) return say(u, mail, between(5000, 5 * MIN));
      const d = between(2000, MIN); say(u, "what?", d); comment(u, "Guide", "p9", d + between(0, 40_000));
    }
    if (u.plan === "chatty") { say(u, "hey!", between(0, 2000)); say(u, mail, between(3000, 10 * MIN)); }
  };

  /* ---- fake Instagram ---- */
  const typed = [], ghosts = new Set(), ghostRuns = new Set();
  const outbox = [], publicReplies = [], usedComments = new Set(), firstCalls = [], lookupTimes = [];
  const outageAt = start + between(MIN, 10 * MIN), blockAt = start + between(0, 2 * MIN);
  const inWindow = (t, from, len) => len && t >= from && t < from + len;
  if (f.byHand) for (const u of users.values()) if (R() < f.byHand) later(between(MIN, 40 * MIN), () => {
    const m = { mid: "hand" + ++seq, user: u, text: "Hey, it's me, the owner. Anything I can help with?", at: now() };
    typed.push(m); webhook({ account: 1, kind: "echo", id: m.mid, user: u.id, payload: { mid: m.mid, text: m.text }, at: m.at }, between(100, 8000));
  });
  const deliver = (u, s) => {
    const m = { mid: "mid" + ++seq, user: u, text: f.rewrite ? s.body.replace(/https:\S+/, (l) => `https://l.instagram.com/?u=${encodeURIComponent(l)}`) : s.body, at: now(), send: s };
    outbox.push(m);
    (s.kind === "private_reply" ? u.asks : s.kind === "dm" ? u.links : []).push?.(m);
    if (R() >= f.echoLoss) webhook({ account: 1, kind: "echo", id: m.mid, user: u.id, payload: { mid: m.mid, text: m.text }, at: m.at }, R() < f.echoSlow ? between(2 * MIN, 8 * MIN) : between(100, 8000));
    react(u, s.kind);
    return m;
  };
  async function call(s) {
    if (s.kind === "private_reply") firstCalls.push(now());
    await real((R() < f.slow ? between(2 * MIN, 5 * MIN) : between(150, 2500)) / SPEED);
    const t = now(), com = comments.get(s.comment_id), u = s.kind === "private_reply" || s.kind === "comment_reply" ? com.user : users.get(s.user);
    if (inWindow(t, outageAt, f.outage)) return { result: "auth" };
    if (s.kind === "comment_reply" && inWindow(t, blockAt, f.publicBlock)) return { result: "rate" };
    if (R() < f.rate) return { result: "rate" };
    if (R() < f.reject) return { result: "rejected", note: "blocked" };
    if (R() < f.never) return { result: "unknown" };
    if (s.kind === "comment_reply") { publicReplies.push({ comment: s.comment_id, at: t, run: s.run_id, started: s.started_at }); return R() < f.lost ? { result: "unknown" } : { result: "sent", mid: "pub" + ++seq }; }
    if (s.kind === "private_reply") {
      if (usedComments.has(s.comment_id)) { flag("second first-DM attempted for one comment", s.comment_id); return { result: "rejected", note: "already used" }; }
      if (t > com.at + cfg.firstWindow) return { result: "rejected", note: "window" };
      usedComments.add(s.comment_id);
    } else if (t > u.lastInbound + cfg.replyWindow) return { result: "rejected", note: "window" };
    if (f.ghost && R() < f.ghost) { const mid = "ghost" + ++seq; ghosts.add(mid); ghostRuns.add(s.run_id); return { result: "sent", mid, recipient: u.id }; }
    const m = deliver(u, s);
    if (R() < 0.3) await real(between(500, 6000) / SPEED); // the echo can beat the response
    return R() < f.lost ? { result: "unknown" } : { result: "sent", mid: m.mid, recipient: u.id };
  }
  // By person: the messages in the conversation. By ID: that one message, even if we don't know the person.
  async function lookup({ user, mid }) {
    const t = now(); stats.lookups++;
    while (lookupTimes.length && lookupTimes[0] <= t - 1000) lookupTimes.shift();
    if (lookupTimes.length >= 2) { stats.lookup429++; throw new Error("429"); }
    lookupTimes.push(t);
    await real(between(200, 1500) / SPEED);
    if (R() < f.lookupFail) throw new Error("lookup failed");
    return [...outbox, ...typed].filter((m) => (mid ? m.mid === mid : m.user.id === user) && m.at <= now() - 3000); // slightly stale, like a real read
  }
  if (f.outage) later(outageAt + f.outage - start, () => db.query("UPDATE account_limits SET paused_until=0, paused_reason=NULL WHERE paused_reason='auth'"));

  /* ---- workers ---- */
  const loop = async (step) => {
    const c = await connect();
    while (!stopped) {
      let did = false;
      try { did = await step(c); } catch (e) {
        if (e instanceof Crash) { stats.crashes++; await real(30); }
        else if (e.code === "40P01") { stats.deadlocks++; flag("deadlock", e.message); }
        else if (e.code === "23505") stats.uniqueErrors++;
        else { flag("unexpected error", `${e.message} ${e.stack?.split("\n")[1] ?? ""}`); await real(50); }
      }
      if (!did) await real(6);
    }
  };
  const maybeCrash = (p) => { if (R() < p) throw new Crash(); };
  const router = async (c) => { const ev = await E.claimEvent(c); if (!ev) return false; maybeCrash(f.crash / 4); await E.handle(c, ev, () => maybeCrash(f.crash / 3)); return true; };
  const sender = async (c) => {
    const cand = await E.pick(c, 1); if (!cand) return false;
    const s = await E.claimSend(c, cand); if (!s) return false;
    maybeCrash(f.crash / 3);
    const res = await call(s);
    maybeCrash(f.crash);
    if (res.result !== "unknown") await E.record(c, s, 1, res);
    return true;
  };
  const crossOff = async (c) => {
    const s = await E.nextUnreported(c); if (!s) return false; maybeCrash(f.crash / 4);
    let seen; try { seen = await lookup({ mid: s.platform_message_id }); } catch { return true; }
    stats.crossOff = (stats.crossOff ?? 0) + 1;
    await E.followUp(c, s, seen.length > 0);
    return true;
  };
  const sweeper = async (c) => {
    await E.sweepDeadlines(c); await E.sweepExpired(c);
    const s = await E.nextUncertain(c); if (!s) return crossOff(c); maybeCrash(f.crash / 4);
    if (!s.user || s.kind === "comment_reply") { await E.resolve(c, s, null); return true; }
    let seen; try { seen = await lookup({ user: s.user }); } catch { return true; }
    const known = new Set((await c.query("SELECT platform_message_id FROM sends WHERE platform_message_id = ANY($1)", [seen.map((m) => m.mid)])).rows.map((r) => r.platform_message_id));
    const hit = seen.find((m) => m.at >= Number(s.started_at) && (!cfg.echoWindow || m.at <= Number(s.started_at) + cfg.echoWait) && !known.has(m.mid) && E.same(s.body, m.text));
    await E.resolve(c, s, hit?.mid ?? null);
    return true;
  };
  const work = [router, router, router, sender, sender, sender, sender, sweeper, sweeper].map(loop);

  /* ---- run until nothing is left to do ---- */
  const LIMIT = 6 * HOUR; let quiet = 0;
  while (quiet < 3) {
    await real(60);
    const { rows: [q] } = await db.query(`SELECT (SELECT count(*) FROM runs WHERE status IN ('active','waiting')) + (SELECT count(*) FROM events WHERE processed_at IS NULL)
      + (SELECT count(*) FROM sends WHERE status IN ('queued','sending') OR (status='unknown' AND note IS NULL))
      ${cfg.crossOff ? `+ (SELECT count(*) FROM sends s WHERE s.note IS NULL AND ${UNREPORTED})` : ""} AS n`);
    quiet = Number(q.n) === 0 && timers === 0 ? quiet + 1 : 0;
    if (now() - start > LIMIT) {
      const { rows } = await db.query(`SELECT r.id, r.status, r.step_index, (SELECT json_agg(json_build_object('k',kind,'s',status,'n',note)) FROM sends WHERE run_id=r.id) AS sends FROM runs r WHERE status IN ('active','waiting') LIMIT 3`);
      flag("stuck: work left after 6 simulated hours", JSON.stringify({ left: q.n, timers, rows })); break;
    }
  }
  stopped = true; await Promise.all(work);

  /* ---- what must be true ---- */
  const runs = (await db.query("SELECT r.*, k.platform_user_id, k.opted_out_at FROM runs r LEFT JOIN contacts k ON k.id=r.contact_id")).rows;
  const sends = new Map((await db.query("SELECT * FROM sends")).rows.map((s) => [s.id, s]));
  const count = (list, key) => list.reduce((m, x) => m.set(key(x), (m.get(key(x)) ?? 0) + 1), new Map());
  const links = count(outbox.filter((m) => m.send.kind === "dm"), (m) => m.send.run_id);
  const asks = count(outbox.filter((m) => m.send.kind === "private_reply"), (m) => m.send.run_id);
  const pubs = count(publicReplies, (p) => p.run);
  for (const m of outbox) {
    const stop = runs.find((r) => r.platform_user_id === m.user.id)?.opted_out_at;
    if (stop && Number(m.send.started_at) > Number(stop)) flag("message sent after STOP was processed", `${m.send.kind} to ${m.user.id}`);
  }
  // Sends that started after the event that should have stopped them.
  const handled = (await db.query("SELECT platform_user_id AS u, outcome, processed_at, received_at, occurred_at AS at FROM events WHERE kind='message'")).rows;
  let afterStopArrived = 0, stopUnknownId = 0;
  for (const m of outbox) {
    const r = runs.find((x) => x.id === m.send.run_id), at = Number(m.send.started_at);
    if (r.ended_at && at > Number(r.ended_at)) flag("message sent for a run that had already ended", `${m.send.kind}, run ${r.status}`);
    if (m.send.kind === "retry" && r.answered_at && at > Number(r.answered_at)) flag("asked again after a valid answer", r.id);
    if (handled.some((e) => e.u === m.user.id && e.outcome === "stop" && at > Number(e.received_at) + 1000)) { if (m.send.user) afterStopArrived++; else stopUnknownId++; }
  }
  for (const p of publicReplies) {
    const r = runs.find((x) => x.id === p.run);
    if (r.finish_reason === "opted out" && Number(p.started) > Number(r.ended_at)) flag("public reply after STOP", r.id);
  }
  const mids = count([...sends.values()].filter((s) => s.platform_message_id), (s) => s.platform_message_id);
  for (const [mid, n] of mids) if (n > 1) flag("one message recorded for two sends", mid);
  for (const s of sends.values()) { // did we credit the right message to the right run?
    const m = s.platform_message_id && outbox.find((x) => x.mid === s.platform_message_id);
    if (m && m.send.run_id !== s.run_id) flag("message credited to the wrong run", `${s.kind} run ${s.run_id}, really ${m.send.run_id}`);
  }
  for (const r of runs) {
    const nLink = links.get(r.id) ?? 0, nAsk = asks.get(r.id) ?? 0;
    if (nLink > 2) flag("link sent more than twice", r.id);
    if (nAsk > 1) flag("first DM sent twice", r.id);
    if ((pubs.get(r.id) ?? 0) > 1) flag("public reply posted twice", r.id);
    if (pubs.get(r.id) && !nAsk && !ghostRuns.has(r.id)) flag("public reply without a DM", r.id);
    if (r.status === "completed" && !nLink && !ghostRuns.has(r.id)) flag("completed but the link never arrived", r.id);
    if (r.status === "unanswered" && r.finish_reason === "deadline" && r.platform_user_id) {
      const u = users.get(r.platform_user_id), ask = outbox.find((m) => m.send.run_id === r.id);
      const next = u.asks.find((a) => ask && a.at > ask.at)?.at ?? Infinity;
      if (ask && u.said.some((s) => s.text.includes("@") && s.at > ask.at && s.at < next && s.at <= Number(r.wait_until) && handled.some((e) => e.u === u.id && Number(e.at) === s.at && Number(e.received_at) <= Number(r.wait_until)))) flag("answer in time but ignored", r.id);
    }
  }
  const perPost = count(outbox.filter((m) => m.send.kind === "private_reply"), (m) => { const c = comments.get(m.send.comment_id); return [m.user.id, c.post, c.word.toLowerCase()].join(); });
  const asked2 = [...perPost.values()].filter((n) => n > 1).length;
  const asked2known = [...perPost].filter(([k, n]) => n > 1 && !users.get(k.split(",")[0]).hidden).length;
  if (asked2known) flag("asked twice on one post, though the ID was known", asked2known);
  firstCalls.sort((a, b) => a - b);
  for (let i = 0; i + 750 < firstCalls.length; i++) if (firstCalls[i + 750] - firstCalls[i] < HOUR) { flag("over 750 first DMs in an hour", i); break; }

  // Quality of service, not correctness.
  const waits = [];
  for (const u of users.values()) { const a = u.said.find((s) => s.text.includes("@")); const l = a && u.links.find((x) => x.at > a.at); if (l) waits.push((l.at - a.at) / 1000); }
  const askWaits = [...comments.entries()].map(([id, c]) => [c, outbox.find((m) => m.send.kind === "private_reply" && m.send.comment_id === id)]).filter(([, m]) => m).map(([c, m]) => (m.at - c.at) / 1000);
  const publicMissing = runs.filter((r) => asks.get(r.id) && !pubs.get(r.id) && r.status !== "cancelled").length;
  const answeredNoLink = [...users.values()].filter((u) => u.said.some((s) => s.text.includes("@")) && !u.said.some((s) => /^stop$/i.test(s.text)) && !u.links.length).length;
  const why = {};
  for (const u of users.values()) {
    if (!u.said.some((s) => s.text.includes("@")) || u.said.some((s) => /^stop$/i.test(s.text)) || u.links.length) continue;
    const mine = runs.filter((r) => comments.get(r.comment_id).user === u), last = mine[mine.length - 1];
    const k = mine.some((r) => !r.contact_id) ? "ID never learned" : last.finish_reason ?? last.status; why[k] = (why[k] ?? 0) + 1;
  }
  const report = await audit(db);
  if (cfg.crossOff) { // The list must hold exactly the DMs that never arrived, no more and no fewer.
    const left = new Set(report.left.map((s) => s.mid));
    for (const mid of ghosts) if (mids.has(mid)) { stats.ghosts = (stats.ghosts ?? 0) + 1; if (!left.has(mid)) flag("a DM never arrived and the list missed it", mid); }
    for (const mid of left) if (!ghosts.has(mid)) flag("false alarm: the DM did arrive", mid);
    if (report.left.some((s) => !s.note)) flag("left on the list but nobody looked it up", "");
  }
  stats.byHand = typed.length;
  const outcome = Object.fromEntries((await db.query("SELECT status||coalesce(': '||finish_reason,'') AS k, count(*)::int AS n FROM runs GROUP BY 1")).rows.map((r) => [r.k, r.n]));
  await Promise.all(clients.map((c) => c.end().catch(() => {})));
  return {
    seed, fault, bad, stats, outcome, audit: report, runs: runs.length,
    linkRuns: links.size, duplicateLinks: [...links.values()].filter((n) => n > 1).length, answeredNoLink, askedTwice: asked2, waits, askWaits, publicMissing, afterStopArrived, stopUnknownId, why,
    falseUnconfirmed: runs.filter((r) => r.finish_reason === "delivery unconfirmed" && links.get(r.id)).length,
    minutes: Math.round((now() - start) / MIN),
  };
}
