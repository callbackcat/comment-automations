// A viral post has 2,000 people waiting. Ten people then comment on another post of the same account.
// How many first DMs go out before those ten are served?
import pg from "pg";
import { Engine, SCHEMA, ingest, HOUR } from "./engine.mjs";
import { DESIGNS } from "./sim.mjs";
const HOST = process.env.SIM_PG ?? "postgres://postgres@127.0.0.1:55439";
const admin = new pg.Client({ connectionString: `${HOST}/postgres` }); await admin.connect();
for (const rotatePosts of [false, true]) {
  await admin.query("DROP DATABASE IF EXISTS sim_rotation WITH (FORCE)"); await admin.query("CREATE DATABASE sim_rotation");
  const c = new pg.Client({ connectionString: `${HOST}/sim_rotation` }); await c.connect(); await c.query(SCHEMA);
  await c.query("INSERT INTO account_limits (account_id) VALUES (1)"); await c.query("INSERT INTO automations VALUES (1,1,'pricing',1)");
  let clock = 1e9; const E = new Engine({ ...DESIGNS.reviewed, rotatePosts, firstWindow: 168 * HOUR }, () => clock);
  for (let i = 0; i < 2010; i++) await ingest(c, clock, { account: 1, kind: "comment", id: "c" + i, user: "u" + i, payload: { text: "pricing", post: i < 2000 ? "viral" : "small" }, at: clock + i });
  for (let ev; (ev = await E.claimEvent(c));) await E.handle(c, ev);
  let sent = 0, small = 0;
  while (small < 10) { clock += 5000; const s = await E.claimSend(c, await E.pick(c, 1)); sent++; if (Number(s.user.slice(1)) >= 2000) small++; await E.record(c, s, 1, { result: "sent", mid: "m" + s.id, recipient: s.user }); await c.query("UPDATE sends SET status='sent' WHERE kind='comment_reply' AND status='queued'"); }
  console.log(`rotate posts: ${String(rotatePosts).padEnd(5)}  ten people on the small post served after ${sent} first DMs (${Math.round(sent * 5 / 60)} minutes)`);
  await c.end();
}
await admin.query("DROP DATABASE sim_rotation WITH (FORCE)"); await admin.end();
