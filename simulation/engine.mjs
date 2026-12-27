// The design from submission.md, implemented against real Postgres.
// Every function here runs inside one short transaction. Nothing in this file calls Instagram.
// Times are simulated milliseconds (bigint), so days can pass in seconds.

export const MIN = 60_000, HOUR = 60 * MIN;
export const FOREVER = 9e15;

export const SCHEMA = `
CREATE TABLE automations (id int PRIMARY KEY, account_id int NOT NULL, keyword text NOT NULL, priority int NOT NULL);
CREATE TABLE contacts (
  id serial PRIMARY KEY, account_id int NOT NULL, platform_user_id text NOT NULL,
  last_inbound_at bigint, opted_out_at bigint, UNIQUE (account_id, platform_user_id));
CREATE TABLE events (
  id serial PRIMARY KEY, account_id int NOT NULL, kind text NOT NULL, platform_event_id text NOT NULL,
  platform_user_id text, payload jsonb NOT NULL, occurred_at bigint NOT NULL, received_at bigint NOT NULL,
  next_attempt_at bigint NOT NULL DEFAULT 0, attempts int NOT NULL DEFAULT 0, processed_at bigint, outcome text);
CREATE UNIQUE INDEX events_once ON events (account_id, kind, platform_event_id);
CREATE INDEX events_pending ON events (next_attempt_at) WHERE processed_at IS NULL;
CREATE INDEX events_pending_by_person ON events (account_id, platform_user_id) WHERE processed_at IS NULL;
CREATE INDEX events_by_person ON events (account_id, platform_user_id, kind);
CREATE TABLE runs (
  id serial PRIMARY KEY, automation_id int NOT NULL, account_id int NOT NULL, contact_id int REFERENCES contacts,
  trigger_event_id int NOT NULL REFERENCES events, post_id text NOT NULL, comment_id text NOT NULL, commented_at bigint NOT NULL,
  status text NOT NULL, step_index int NOT NULL DEFAULT 0, email text, invalid_answers int NOT NULL DEFAULT 0,
  wait_until bigint, finish_reason text, ended_at bigint, answered_at bigint);
CREATE UNIQUE INDEX runs_one_per_trigger ON runs (trigger_event_id);
CREATE UNIQUE INDEX runs_one_live_per_contact ON runs (contact_id) WHERE status IN ('active', 'waiting');
CREATE INDEX runs_deadline ON runs (wait_until) WHERE status = 'waiting';
CREATE INDEX runs_history ON runs (contact_id, automation_id, post_id);
CREATE TABLE sends (
  id serial PRIMARY KEY, run_id int NOT NULL REFERENCES runs, account_id int NOT NULL, step_index int NOT NULL, attempt int NOT NULL,
  kind text NOT NULL, body text NOT NULL, status text NOT NULL DEFAULT 'queued', send_after bigint NOT NULL DEFAULT 0,
  expires_at bigint NOT NULL, started_at bigint, platform_message_id text, note text);
CREATE UNIQUE INDEX sends_once ON sends (run_id, step_index, attempt);
CREATE INDEX sends_queued ON sends (account_id, id) WHERE status = 'queued';
CREATE INDEX sends_open ON sends (status, started_at) WHERE status IN ('sending', 'unknown');
CREATE INDEX sends_mid ON sends (platform_message_id);
CREATE INDEX sends_reported ON sends (account_id, send_after) WHERE platform_message_id IS NOT NULL AND kind <> 'comment_reply';
CREATE TABLE account_limits (
  account_id int PRIMARY KEY, next_private_reply_at bigint NOT NULL DEFAULT 0,
  paused_until bigint NOT NULL DEFAULT 0, paused_reason text,
  next_lookup_at bigint NOT NULL DEFAULT 0);
`;

export const TEXT = {
  ask: "Happy to help! What's your email?",
  public: "Sent you a DM!",
  retry: "That doesn't look like an email. Could you try again?",
  link: "Here you go: https://example.com/pricing",
};
const EMAIL = /[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}/i;
const WAIT_STEP = 2, LINK_STEP = 3;
// A DM with a message ID that Instagram hasn't reported back. Uses the index events_once.
export const UNREPORTED = `s.platform_message_id IS NOT NULL AND s.kind<>'comment_reply'
  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.account_id=s.account_id AND e.kind='echo' AND e.platform_event_id=s.platform_message_id)`;
const one = async (c, q, p) => (await c.query(q, p)).rows[0];

export async function tx(c, fn) {
  await c.query("BEGIN");
  try { const r = await fn(); await c.query("COMMIT"); return r; }
  catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
}

export async function ingest(c, now, ev) {
  await c.query(`INSERT INTO events (account_id, kind, platform_event_id, platform_user_id, payload, occurred_at, received_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
  [ev.account, ev.kind, ev.id, ev.user ?? null, ev.payload, ev.at, now]);
}

export class Engine {
  // cfg switches individual rules on and off, so a run can prove that a rule is needed.
  constructor(cfg, now, account = 1) { this.cfg = cfg; this.now = now; this.account = account; }

  same(sent, seen) {
    if (sent === seen) return true;
    if (this.cfg.match === "exact") return false;
    const strip = (s) => s.replace(/https?:\/\/\S+/g, "<link>").replace(/\s+/g, " ").trim();
    return strip(sent) === strip(seen);
  }

  async lockContact(c, account, user) {
    await c.query("INSERT INTO contacts (account_id, platform_user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [account, user]);
    return one(c, "SELECT * FROM contacts WHERE account_id=$1 AND platform_user_id=$2 FOR UPDATE", [account, user]);
  }
  liveRun(c, contactId) {
    return one(c, "SELECT * FROM runs WHERE contact_id=$1 AND status IN ('active','waiting') FOR UPDATE", [contactId]);
  }

  /* ---- run transitions ---- */
  async queue(c, run, step, attempt, kind, body, expires) {
    await c.query(`INSERT INTO sends (run_id, account_id, step_index, attempt, kind, body, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [run.id, run.account_id, step, attempt, kind, body, expires]);
  }
  async finish(c, run, status, reason) {
    run.status = status;
    await c.query("UPDATE runs SET status=$2, finish_reason=$3, ended_at=$4 WHERE id=$1", [run.id, status, reason, this.now()]);
    if (status !== "superseded" || this.cfg.supersedeCancels)
      await c.query("UPDATE sends SET status='cancelled', note=$2 WHERE run_id=$1 AND status='queued' AND (kind<>'comment_reply' OR $3)",
        [run.id, reason, !this.cfg.publicSide || status === "cancelled"]);
  }
  async enter(c, run, step) {
    const { cfg } = this, now = this.now();
    run.step_index = step;
    if (step === 4) return this.finish(c, run, "completed", "done");
    if (step === WAIT_STEP) {
      run.status = "waiting";
      await c.query("UPDATE runs SET status='waiting', step_index=2, wait_until=$2 WHERE id=$1", [run.id, now + cfg.wait]);
      if (!run.contact_id) return;
      // Answers that arrived before the run was waiting.
      const held = (await c.query(`SELECT e.* FROM events e JOIN contacts k ON k.account_id=e.account_id AND k.platform_user_id=e.platform_user_id
        WHERE k.id=$1 AND e.kind='message' AND e.outcome IN ('held','unmatched')
          AND e.occurred_at >= (SELECT started_at FROM sends WHERE run_id=$2 AND step_index=0 AND attempt=1)
        ORDER BY e.occurred_at, e.id`, [run.contact_id, run.id])).rows;
      for (const ev of held) {
        if (run.status !== "waiting") break;
        await c.query("UPDATE events SET outcome=$2 WHERE id=$1", [ev.id, await this.answer(c, run, ev)]);
      }
      return;
    }
    await c.query("UPDATE runs SET status='active', step_index=$2 WHERE id=$1", [run.id, step]);
    run.status = "active";
    if (step === 0) return this.queue(c, run, 0, 1, "private_reply", TEXT.ask, Number(run.commented_at) + cfg.firstWindow);
    if (step === 1) {
      await this.queue(c, run, 1, 1, "comment_reply", TEXT.public, now + cfg.publicExpiry);
      // Side message: the run starts waiting at once and ignores how this send ends (see the step check in settle).
      return cfg.publicSide ? this.enter(c, run, WAIT_STEP) : undefined;
    }
    const k = await one(c, "SELECT last_inbound_at FROM contacts WHERE id=$1", [run.contact_id]);
    return this.queue(c, run, LINK_STEP, 1, "dm", TEXT.link, Number(k.last_inbound_at) + cfg.replyWindow);
  }
  async answer(c, run, ev) {
    const email = EMAIL.exec(ev.payload.text)?.[0];
    if (email) {
      await c.query("UPDATE runs SET email=$2, answered_at=$3 WHERE id=$1", [run.id, email, this.now()]);
      if (this.cfg.answerCancelsRetry) await this.cancelRetry(c, run.id);
      await this.enter(c, run, LINK_STEP);
      return "answer";
    }
    const n = ++run.invalid_answers;
    await c.query("UPDATE runs SET invalid_answers=$2 WHERE id=$1", [run.id, n]);
    if (n >= 3) await this.finish(c, run, "unanswered", "3 invalid answers");
    else await this.queue(c, run, WAIT_STEP, n, "retry", TEXT.retry, Number(ev.occurred_at) + this.cfg.replyWindow);
    return "invalid";
  }
  cancelRetry(c, runId) {
    return c.query("UPDATE sends SET status='cancelled', note='answered' WHERE run_id=$1 AND step_index=2 AND status='queued'", [runId]);
  }

  /* ---- router ---- */
  async claimEvent(c) {
    const now = this.now();
    return one(c, `UPDATE events SET next_attempt_at=$2, attempts=attempts+1 WHERE id=(
        SELECT id FROM events WHERE processed_at IS NULL AND next_attempt_at<=$1 ORDER BY next_attempt_at, occurred_at LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [now, now + 30_000]);
  }
  handle(c, ev, boom = () => {}) {
    return tx(c, async () => {
      const contact = ev.platform_user_id && await this.lockContact(c, ev.account_id, ev.platform_user_id);
      if (ev.kind === "message") {
        // Take everything this person has sent, oldest first.
        const all = (await c.query(`SELECT * FROM events WHERE account_id=$1 AND platform_user_id=$2 AND kind='message' AND processed_at IS NULL
          ORDER BY occurred_at, id FOR UPDATE`, [ev.account_id, ev.platform_user_id])).rows;
        for (const m of all) { const o = await this.message(c, contact, m); if (o !== "held" || this.cfg.settleHeld) await this.done(c, m, o); }
      } else {
        if (!await one(c, "SELECT 1 FROM events WHERE id=$1 AND processed_at IS NULL FOR UPDATE", [ev.id])) return;
        await this.done(c, ev, ev.kind === "comment" ? await this.comment(c, contact, ev) : await this.echo(c, contact, ev));
      }
      boom();
    });
  }
  done(c, ev, outcome) { return c.query("UPDATE events SET processed_at=$2, outcome=$3 WHERE id=$1", [ev.id, this.now(), outcome]); }

  async comment(c, contact, ev) {
    if (contact?.opted_out_at) return "opted_out";
    const words = ev.payload.text.toLowerCase().split(/\W+/);
    const autos = (await c.query("SELECT * FROM automations WHERE account_id=$1 ORDER BY priority DESC", [ev.account_id])).rows;
    const auto = autos.find((a) => words.includes(a.keyword));
    if (!auto) return "no_match";
    if (contact) {
      const reached = `AND (r.status IN ('active','waiting') OR EXISTS (SELECT 1 FROM sends s WHERE s.run_id=r.id AND s.kind='private_reply' AND s.status IN ('sending','sent','unknown')))`;
      const scope = { any: "", reached, live: "AND r.status IN ('active','waiting')" }[this.cfg.once];
      if (await one(c, `SELECT 1 FROM runs r WHERE contact_id=$1 AND automation_id=$2 AND post_id=$3 ${scope}`, [contact.id, auto.id, ev.payload.post])) return "already_ran";
      const live = await this.liveRun(c, contact.id);
      if (live?.status === "active") return "busy";
      if (live) await this.finish(c, live, "superseded", "newer trigger");
    }
    const run = await one(c, `INSERT INTO runs (automation_id, account_id, contact_id, trigger_event_id, post_id, comment_id, commented_at, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'active') RETURNING *`,
    [auto.id, ev.account_id, contact?.id ?? null, ev.id, ev.payload.post, ev.platform_event_id, ev.occurred_at]);
    await this.enter(c, run, 0);
    return "started";
  }
  async message(c, contact, ev) {
    await c.query("UPDATE contacts SET last_inbound_at=GREATEST(coalesce(last_inbound_at,0),$2) WHERE id=$1", [contact.id, ev.occurred_at]);
    const run = await this.liveRun(c, contact.id);
    if (/^\s*stop\s*$/i.test(ev.payload.text)) {
      await c.query("UPDATE contacts SET opted_out_at=$2 WHERE id=$1", [contact.id, this.now()]);
      if (run) await this.finish(c, run, "cancelled", "opted out");
      return "stop";
    }
    if (!run) return "unmatched";
    if (run.status === "waiting") return this.answer(c, run, ev);
    if (run.step_index > WAIT_STEP) return "ignored";
    const first = await one(c, "SELECT status FROM sends WHERE run_id=$1 AND step_index=0 AND attempt=1", [run.id]);
    return first.status === "queued" ? "ignored" : "held";
  }
  async echo(c, contact, ev) {
    const { mid, text } = ev.payload;
    if (await one(c, "SELECT 1 FROM sends WHERE platform_message_id=$1", [mid])) return "known";
    const open = (await c.query(`SELECT s.*, r.contact_id FROM sends s JOIN runs r ON r.id=s.run_id
      WHERE s.status IN ('sending','unknown') AND s.kind<>'comment_reply' AND s.account_id=$1 AND (r.contact_id=$2 OR r.contact_id IS NULL)
      ORDER BY s.id`, [ev.account_id, contact.id])).rows.filter((s) => this.same(s.body, text)
      && (!this.cfg.echoWindow || (Number(ev.occurred_at) >= Number(s.started_at) && Number(ev.occurred_at) <= Number(s.started_at) + this.cfg.echoWait)));
    const mine = open.filter((s) => s.contact_id === contact.id), unbound = open.filter((s) => !s.contact_id);
    // The same text can go out twice, so take the last one we started before this message.
    const hit = mine.at(-1) ?? (unbound.length === 1 ? unbound[0] : null);
    if (!hit) return "foreign";
    await this.settle(c, hit.id, contact, { result: "sent", mid });
    return "matched";
  }

  /* ---- sender ---- */
  async pick(c, account) {
    // Links, retries and public replies first, then first DMs. A random pick among the oldest few keeps senders off each other's rows.
    const now = this.now();
    for (const first of [false, true]) {
      if (first && this.cfg.rotatePosts) return one(c, `SELECT * FROM (
          SELECT DISTINCT ON (r.post_id) s.id, k.account_id, k.platform_user_id
            FROM sends s JOIN account_limits l ON l.account_id=s.account_id JOIN runs r ON r.id=s.run_id LEFT JOIN contacts k ON k.id=r.contact_id
           WHERE s.status='queued' AND s.account_id=$2 AND s.kind='private_reply' AND s.send_after<=$1 AND s.expires_at>$1 AND l.paused_until<=$1 AND l.next_private_reply_at<=$1
           ORDER BY r.post_id, s.id) oldest_per_post ORDER BY random() LIMIT 1`, [now, account]);
      const s = await one(c, `WITH oldest AS MATERIALIZED (
          SELECT s.id, s.run_id FROM sends s JOIN account_limits l ON l.account_id=s.account_id
           WHERE s.status='queued' AND s.account_id=$2 AND s.kind ${first ? "=" : "<>"} 'private_reply' AND s.send_after<=$1 AND s.expires_at>$1
             AND l.paused_until<=$1 ${first ? "AND l.next_private_reply_at<=$1" : ""}
           ORDER BY s.id LIMIT 100)
        SELECT o.id, k.account_id, k.platform_user_id FROM oldest o JOIN runs r ON r.id=o.run_id LEFT JOIN contacts k ON k.id=r.contact_id ORDER BY random() LIMIT 1`, [now, account]);
      if (s) return s;
    }
  }
  claimSend(c, cand) {
    const { cfg } = this;
    return tx(c, async () => {
      const contact = cand.platform_user_id && cfg.claimLocksContact && await this.lockContact(c, cand.account_id, cand.platform_user_id);
      const { run_id } = await one(c, "SELECT run_id FROM sends WHERE id=$1", [cand.id]);
      const run = await one(c, "SELECT * FROM runs WHERE id=$1 FOR UPDATE", [run_id]);
      const s = await one(c, "SELECT * FROM sends WHERE id=$1 FOR UPDATE", [cand.id]);
      const now = this.now();
      if (s.status !== "queued") return null;
      if (cfg.recheckRun && !["active", "waiting"].includes(run.status) && !(cfg.publicSide && s.kind === "comment_reply" && (run.status !== "cancelled" || !cfg.stopCoversPublic))) {
        await c.query("UPDATE sends SET status='cancelled', note='run ended' WHERE id=$1", [s.id]); return null;
      }
      if (cfg.recheckStep && s.kind !== "comment_reply" && run.step_index !== s.step_index) {
        await c.query("UPDATE sends SET status='cancelled', note='no longer needed' WHERE id=$1", [s.id]); return null;
      }
      if (cfg.recheckPending && contact && await one(c, `SELECT 1 FROM events WHERE account_id=$1 AND platform_user_id=$2 AND kind='message' AND processed_at IS NULL LIMIT 1`,
        [cand.account_id, cand.platform_user_id])) return null;
      if (Number(s.expires_at) <= now) return null;
      const lim = await c.query(s.kind === "private_reply"
        ? "UPDATE account_limits SET next_private_reply_at=$2::bigint+5000 WHERE account_id=$1 AND next_private_reply_at<=$2 AND paused_until<=$2"
        : "SELECT 1 FROM account_limits WHERE account_id=$1 AND paused_until<=$2", [s.account_id, now]);
      if (!lim.rowCount) return null;
      await c.query("UPDATE sends SET status='sending', started_at=$2, note=NULL WHERE id=$1", [s.id, now]);
      return { ...s, started_at: now, comment_id: run.comment_id, user: cand.platform_user_id };
    });
  }
  // Records what the platform adapter reported: sent, rejected, rate, auth. "unknown" is left for the sweeper.
  record(c, s, account, res) {
    return tx(c, async () => {
      const user = res.recipient ?? s.user;
      const contact = user && await this.lockContact(c, account, user);
      if (res.result === "rate" || res.result === "auth") {
        const now = this.now();
        const own = res.result === "rate" && s.kind === "comment_reply" && this.cfg.publicLimit === "own";
        await c.query("UPDATE sends SET status='queued', started_at=NULL, send_after=$2, note=$3 WHERE id=$1 AND status='sending'", [s.id, now + (own ? 2 * MIN : 0), res.result === "rate" ? "rate limited" : "account problem"]);
        if (!own) await c.query("UPDATE account_limits SET paused_until=GREATEST(paused_until,$2), paused_reason=$3 WHERE account_id=$1",
          [account, res.result === "auth" ? FOREVER : now + MIN, res.result]);
        // The run may have ended while the call was in flight.
        await c.query("UPDATE sends s SET status='cancelled', note='run ended' FROM runs r WHERE s.id=$1 AND r.id=s.run_id AND s.status='queued' AND r.status NOT IN ('active','waiting') AND (s.kind<>'comment_reply' OR NOT $2)", [s.id, !!this.cfg.publicSide]);
        return;
      }
      await this.settle(c, s.id, contact, res);
    });
  }
  async settle(c, sendId, contact, res) {
    const { run_id } = await one(c, "SELECT run_id FROM sends WHERE id=$1", [sendId]);
    const run = await one(c, "SELECT * FROM runs WHERE id=$1 FOR UPDATE", [run_id]);
    const s = await one(c, "SELECT * FROM sends WHERE id=$1 FOR UPDATE", [sendId]);
    if (!["sending", "unknown"].includes(s.status)) return;
    // Instagram's own answer says whose message this is. If a guess gave it to another send, that one is open again.
    if (res.mid && this.cfg.crossOff) await c.query("UPDATE sends SET status='unknown', platform_message_id=NULL, note=NULL, send_after=0 WHERE platform_message_id=$1 AND id<>$2", [res.mid, s.id]);
    // From here send_after means "look for Instagram's report after".
    await c.query("UPDATE sends SET status=$2, platform_message_id=$3, note=$4, send_after=$5 WHERE id=$1", [s.id, res.result, res.mid ?? null, res.note ?? null, this.now() + (this.cfg.reportWait ?? 0)]);
    if (contact && !run.contact_id && ["active", "waiting"].includes(run.status)) {
      const other = await this.liveRun(c, contact.id);
      if (other?.status === "waiting") await this.finish(c, other, "superseded", "newer trigger");
      if (other?.status === "active") return this.finish(c, run, "superseded", "person already in a run");
      if (this.cfg.bindChecksStop && contact.opted_out_at) return this.finish(c, run, "cancelled", "opted out");
      run.contact_id = contact.id;
      await c.query("UPDATE runs SET contact_id=$2 WHERE id=$1", [run.id, contact.id]);
      if (run.status === "waiting") return this.enter(c, run, WAIT_STEP); // late ID: look at earlier messages again
    }
    // A late refusal of the first link attempt says nothing about the second.
    if (this.cfg.lastAttemptDecides && res.result === "rejected" && await one(c, "SELECT 1 FROM sends WHERE run_id=$1 AND step_index=$2 AND attempt>$3", [run.id, s.step_index, s.attempt])) return;
    if (this.cfg.recheckStep && s.kind === "private_reply" && res.result === "rejected" && ["active", "waiting"].includes(run.status)) return this.finish(c, run, "failed", "private_reply rejected");
    if (!["active", "waiting"].includes(run.status) || run.step_index !== s.step_index || s.kind === "retry") return;
    if (res.result === "sent" || s.kind === "comment_reply") return this.enter(c, run, s.step_index + 1);
    return this.finish(c, run, "failed", `${s.kind} rejected`);
  }

  /* ---- sweeper ---- */
  async sweepDeadlines(c) {
    const due = (await c.query(`SELECT r.id, k.account_id, k.platform_user_id FROM runs r LEFT JOIN contacts k ON k.id=r.contact_id
      WHERE r.status='waiting' AND r.wait_until+$2<=$1 LIMIT 20`, [this.now(), this.cfg.deadlineGrace])).rows;
    for (const d of due) await tx(c, async () => {
      if (d.platform_user_id) {
        await this.lockContact(c, d.account_id, d.platform_user_id);
        if (await one(c, "SELECT 1 FROM events WHERE account_id=$1 AND platform_user_id=$2 AND kind='message' AND processed_at IS NULL LIMIT 1", [d.account_id, d.platform_user_id])) return;
      }
      const run = await one(c, "SELECT * FROM runs WHERE id=$1 FOR UPDATE", [d.id]);
      if (run.status === "waiting" && Number(run.wait_until) <= this.now()) await this.finish(c, run, "unanswered", "deadline");
    });
  }
  async sweepExpired(c) {
    const due = (await c.query(`SELECT s.id, k.account_id, k.platform_user_id FROM sends s JOIN runs r ON r.id=s.run_id LEFT JOIN contacts k ON k.id=r.contact_id
      WHERE s.status='queued' AND s.expires_at<=$1 LIMIT 20`, [this.now()])).rows;
    for (const d of due) await tx(c, async () => {
      if (d.platform_user_id) await this.lockContact(c, d.account_id, d.platform_user_id);
      const run = await one(c, "SELECT r.* FROM runs r JOIN sends s ON s.run_id=r.id WHERE s.id=$1 FOR UPDATE OF r", [d.id]);
      const s = await one(c, "SELECT * FROM sends WHERE id=$1 FOR UPDATE", [d.id]);
      if (s.status !== "queued") return;
      await c.query("UPDATE sends SET status='cancelled', note='too late'||coalesce(': '||note,'') WHERE id=$1", [s.id]);
      if (!["active", "waiting"].includes(run.status) || run.step_index !== s.step_index || s.kind === "retry") return;
      if (s.kind === "comment_reply") return this.enter(c, run, WAIT_STEP);
      const paused = await one(c, "SELECT paused_reason FROM account_limits WHERE account_id=$1 AND paused_until>$2", [run.account_id, this.now()]);
      await this.finish(c, run, "failed", paused ? "too late: account was paused" : "too late");
    });
  }
  async nextUncertain(c) {
    const now = this.now();
    await c.query("UPDATE sends SET status='unknown', send_after=0 WHERE status='sending' AND started_at<=$1", [now - this.cfg.echoWait]);
    if (this.cfg.paceLookups && !(await c.query("UPDATE account_limits SET next_lookup_at=$2 WHERE account_id=$1 AND next_lookup_at<=$3 AND EXISTS (SELECT 1 FROM sends WHERE account_id=$1 AND status='unknown' AND note IS NULL AND send_after<=$3)",
      [this.account, now + 1000, now])).rowCount) return;
    // send_after doubles as "look again after". The lease stops two sweepers asking about the same send.
    return one(c, `UPDATE sends SET send_after=$2 WHERE id=(SELECT id FROM sends WHERE account_id=$3 AND status='unknown' AND note IS NULL AND send_after<=$1
        ORDER BY send_after LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING *, (SELECT k.platform_user_id FROM runs r JOIN contacts k ON k.id=r.contact_id WHERE r.id=run_id) AS user`, [now, now + 30_000, this.account]);
  }
  // found: message ID, or null when a lookup worked and found nothing (or could not be made).
  resolve(c, s, found) {
    return tx(c, async () => {
      const contact = s.user && await this.lockContact(c, s.account_id, s.user);
      // Someone else may have claimed this message since we looked. Then we look again later.
      if (found && await one(c, "SELECT 1 FROM sends WHERE platform_message_id=$1 AND id<>$2", [found, s.id])) return;
      if (found) {
        await this.settle(c, s.id, contact, { result: "sent", mid: found });
        if (await one(c, "SELECT 1 FROM sends WHERE id=$1 AND platform_message_id=$2", [s.id, found])) await this.reported(c, s, found);
        return;
      }
      const run = await one(c, "SELECT * FROM runs WHERE id=$1 FOR UPDATE", [s.run_id]);
      const cur = await one(c, "SELECT * FROM sends WHERE id=$1 FOR UPDATE", [s.id]);
      if (cur.status !== "unknown" || cur.note) return;
      await c.query("UPDATE sends SET note='unconfirmed' WHERE id=$1", [s.id]);
      if (!["active", "waiting"].includes(run.status) || run.step_index !== s.step_index || s.kind === "retry") return;
      if (s.kind !== "dm") return this.enter(c, run, WAIT_STEP);
      if (s.attempt >= 2) return this.finish(c, run, "failed", "delivery unconfirmed");
      const k = await one(c, "SELECT last_inbound_at FROM contacts WHERE id=$1", [run.contact_id]);
      await this.queue(c, run, LINK_STEP, 2, "dm", TEXT.link, Number(k.last_inbound_at) + this.cfg.replyWindow);
    });
  }

  /* ---- crossing off: every DM we have an ID for should be reported back by Instagram ---- */
  // The report was lost, but we saw the message ourselves. Write the report down, so the DM is crossed off.
  // If the real one still shows up, the unique index on events drops it.
  reported(c, s, mid) {
    return c.query(`INSERT INTO events (account_id, kind, platform_event_id, platform_user_id, payload, occurred_at, received_at, processed_at, outcome)
      VALUES ($1,'echo',$2,$3,'{}',$4,$4,$4,'looked_up') ON CONFLICT DO NOTHING`, [s.account_id, mid, s.user ?? null, this.now()]);
  }
  async nextUnreported(c) {
    if (!this.cfg.crossOff) return;
    const now = this.now();
    const due = await one(c, `SELECT s.id FROM sends s WHERE s.account_id=$1 AND s.send_after BETWEEN $2 AND $3 AND s.note IS NULL AND ${UNREPORTED} ORDER BY s.send_after LIMIT 1`,
      [this.account, now - 24 * HOUR, now]);
    if (!due || !(await c.query("UPDATE account_limits SET next_lookup_at=$2 WHERE account_id=$1 AND next_lookup_at<=$3", [this.account, now + 1000, now])).rowCount) return;
    return one(c, "UPDATE sends SET send_after=$2 WHERE id=$1 AND send_after<=$3 RETURNING *", [due.id, now + 30_000, now]);
  }
  // seen: does Instagram have this message? If not, a person should look. It is never sent again.
  followUp(c, s, seen) {
    return seen ? this.reported(c, s, s.platform_message_id) : c.query("UPDATE sends SET note='Instagram does not have it' WHERE id=$1", [s.id]);
  }
}
