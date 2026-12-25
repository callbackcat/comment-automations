// The self-check: three cheap queries that ask "did we send everything we owe?"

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

// 3. Checksum. The DMs we recorded as sent, against the ones Instagram reported back.
//    Count plus sum of hashes: order doesn't matter, and it can be kept as a running total.
export const CHECKSUM = `
SELECT o.n AS ours, t.n AS theirs, o.n = t.n AND o.h = t.h AS match
  FROM (SELECT count(*) AS n, coalesce(sum(hashtextextended(platform_message_id, 0)::numeric), 0) AS h FROM sends
         WHERE platform_message_id IS NOT NULL AND kind <> 'comment_reply') o,
       (SELECT count(*) AS n, coalesce(sum(hashtextextended(platform_event_id, 0)::numeric), 0) AS h FROM events WHERE kind = 'echo') t`;

export async function audit(db) {
  const receipts = (await db.query(RECEIPTS)).rows, balance = (await db.query(BALANCE)).rows, [sum] = (await db.query(CHECKSUM)).rows;
  return { receipts: receipts.map((r) => `${r.status}: ${r.code}`), balance: balance.length, checksum: sum.match, ours: Number(sum.ours), theirs: Number(sum.theirs) };
}
