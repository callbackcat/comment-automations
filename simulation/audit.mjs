// The self-check: three cheap queries that ask "did we send everything we owe?"
import { FOREVER, UNREPORTED } from "./engine.mjs";

// 1. Receipts. Each run is boiled down to a short code, one mark per message:
//    D first DM, P public reply, R retry text, L link;  + sent, x rejected, ? unknown, - cancelled, . still open
//    A healthy completed run reads "D+ P+ L+". Any run whose code doesn't fit its status is returned.
export const RECEIPTS = `
WITH receipt AS (
  SELECT r.id, r.status, r.wait_until,
         coalesce(string_agg(CASE s.kind WHEN 'private_reply' THEN 'D' WHEN 'comment_reply' THEN 'P' WHEN 'retry' THEN 'R' ELSE 'L' END
           || CASE s.status WHEN 'sent' THEN '+' WHEN 'rejected' THEN 'x' WHEN 'unknown' THEN '?' WHEN 'cancelled' THEN '-' ELSE '.' END,
           ' ' ORDER BY s.step_index, s.attempt), '') AS code
    FROM runs r LEFT JOIN sends s ON s.run_id = r.id GROUP BY r.id)
SELECT * FROM receipt WHERE NOT CASE status
  WHEN 'completed'  THEN code ~ '^D[+?]( P[+x?.-])?( R[+x?-])*( L[?x-])?( L[+])( L[+?x-])?$'
  WHEN 'unanswered' THEN code ~ '^D[+?]( P[+x?.-])?( R[+x?-])*$'
  WHEN 'superseded' THEN code ~ '^D[+?]' AND code !~ 'L'
  WHEN 'cancelled'  THEN code ~ '^D' AND code !~ '^D\\.'
  WHEN 'failed'     THEN code ~ '[x?-]'
  WHEN 'active'     THEN code ~ '[.?]( |$)'
  WHEN 'waiting'    THEN code ~ '^D[+?]' AND code !~ 'L'
END`;

// 2. Conservation. Every handled comment that says it started a run has exactly one, and no run lacks a comment.
export const BALANCE = `
SELECT coalesce(e.account_id, r.account_id) AS account_id, count(*) FILTER (WHERE e.outcome = 'started') AS started, count(r.id) AS runs
  FROM (SELECT * FROM events WHERE kind = 'comment' AND processed_at IS NOT NULL) e
  FULL JOIN runs r ON r.trigger_event_id = e.id
 GROUP BY 1 HAVING count(*) FILTER (WHERE (e.outcome = 'started') IS DISTINCT FROM (r.id IS NOT NULL)) > 0`;

// 3. Cross off. The DMs we sent that Instagram never reported back, by ID.
//    $1 is the current time: a DM gets 5 minutes before it counts. The sweeper looks these up first,
//    so what stays here with a note is for a person to check.
export const LEFT = `SELECT s.id, s.run_id, s.kind, s.platform_message_id AS mid, s.note FROM sends s WHERE (s.note IS NOT NULL OR s.send_after <= $1) AND ${UNREPORTED} ORDER BY s.id`;

// By default as if those 5 minutes have passed for everything.
export async function audit(db, now = FOREVER) {
  const receipts = (await db.query(RECEIPTS)).rows, balance = (await db.query(BALANCE)).rows, left = (await db.query(LEFT, [now])).rows;
  return { receipts: receipts.map((r) => `${r.status}: ${r.code}`), balance: balance.length, left };
}
