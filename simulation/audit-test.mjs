// Does the self-check notice when something is wrong? Break a healthy database in known ways and look.
// Needs the database left behind by: node volume.mjs --keep
import pg from "pg";
import { audit } from "./audit.mjs";

const db = new pg.Client({ connectionString: `${process.env.SIM_PG ?? "postgres://postgres@127.0.0.1:55439"}/sim_volume` }); await db.connect();
const some = "(SELECT id FROM runs WHERE status='completed' LIMIT 1)";
const FAULTS = [
  ["nothing broken", "SELECT 1"],
  ["a link was never queued", `DELETE FROM sends WHERE kind='dm' AND run_id=${some}`],
  ["a link was cancelled but the run says completed", `UPDATE sends SET status='cancelled' WHERE kind='dm' AND run_id=${some}`],
  ["a run is active with nothing left to send", `UPDATE runs SET status='active' WHERE id=${some}`],
  ["a comment was handled but its run is missing", `WITH r AS (DELETE FROM sends WHERE run_id=${some} RETURNING run_id) DELETE FROM runs WHERE id IN (SELECT run_id FROM r)`],
  ["we recorded a DM that Instagram never reported", "DELETE FROM events WHERE id=(SELECT id FROM events WHERE kind='echo' LIMIT 1)"],
  ["the owner typed a DM by hand (not a fault)", "INSERT INTO events (account_id,kind,platform_event_id,payload,occurred_at,received_at) VALUES (1,'echo','stranger','{}',0,0)"],
  ["a DM was saved with the wrong message ID", "UPDATE sends SET platform_message_id='wrong' WHERE id=(SELECT id FROM sends WHERE kind='dm' LIMIT 1)"],
];
// Known limits: these can't be seen from inside our own database.
const BLIND = [["the webhook for a comment never arrived", "SELECT 1"]];
for (const [what, sql] of FAULTS) {
  await db.query("BEGIN"); await db.query("SET LOCAL session_replication_role = replica"); await db.query(sql);
  const a = await audit(db); await db.query("ROLLBACK");
  const caught = [a.receipts.length && `receipts (${a.receipts[0]})`, a.balance && "balance", a.left.length && `cross off (${a.left.map((s) => `${s.kind} of run ${s.run_id}`)})`].filter(Boolean);
  console.log(`${what.padEnd(50)} ${caught.join(", ") || "all clear"}`);
}
for (const [what] of BLIND) console.log(`${what.padEnd(50)} not visible: compare with Instagram's comments_count`);
await db.end();
