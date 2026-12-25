// How fast are the database paths on their own? Real time, no simulated clock.
// One account goes viral with 10,000 comments while 200 other accounts get 10 each.
// Then everyone answers at once. Instagram is a 200 ms sleep, so the 750-an-hour limit is switched off here.
import pg from "pg";
import { performance } from "node:perf_hooks";
import { Engine, SCHEMA, ingest, HOUR } from "./engine.mjs";
import { DESIGNS } from "./sim.mjs";
import { audit, RECEIPTS, BALANCE, CHECKSUM } from "./audit.mjs";

const HOST = process.env.SIM_PG ?? "postgres://postgres@127.0.0.1:55439", VIRAL = 10_000, OTHERS = 200, EACH = 10;
const admin = new pg.Client({ connectionString: `${HOST}/postgres` }); await admin.connect();
await admin.query("DROP DATABASE IF EXISTS sim_volume WITH (FORCE)"); await admin.query("CREATE DATABASE sim_volume");
const url = `${HOST}/sim_volume`, conns = [];
const connect = async () => { const c = new pg.Client({ connectionString: url }); await c.connect(); conns.push(c); return c; };
const db = await connect(); await db.query(SCHEMA);
const accounts = Array.from({ length: OTHERS + 1 }, (_, i) => i + 1);
for (const a of accounts) { await db.query("INSERT INTO account_limits (account_id) VALUES ($1)", [a]); await db.query("INSERT INTO automations VALUES ($1,$1,'pricing',1)", [a]); }

const now = () => Date.now(), E = new Engine({ ...DESIGNS.reviewed, wait: 24 * HOUR, replyWindow: 24 * HOUR, firstWindow: 168 * HOUR }, now);
const pool = async (n, items, fn) => { let i = 0; await Promise.all(Array.from({ length: n }, async () => { const c = await connect(); while (i < items.length) await fn(c, items[i++]); })); };
const pct = (a, q) => { a.sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(a.length * q))]?.toFixed(1); };
const report = (what, n, ms, lat) => console.log(`${what.padEnd(34)} ${String(n).padStart(6)} in ${(ms / 1000).toFixed(1).padStart(5)} s  = ${String(Math.round(n / ms * 1000)).padStart(5)}/s   p50 ${pct(lat, .5)} ms  p99 ${pct(lat, .99)} ms`);
const timed = async (what, workers, items, fn) => { const lat = [], t = performance.now(); await pool(workers, items, async (c, x) => { const s = performance.now(); await fn(c, x); lat.push(performance.now() - s); }); report(what, items.length, performance.now() - t, lat); };
const drain = async (what, workers, n) => {
  const lat = [], t = performance.now(); let left = n;
  await Promise.all(Array.from({ length: workers }, async () => { const c = await connect(); for (;;) { const s = performance.now(), ev = await E.claimEvent(c); if (!ev) return; await E.handle(c, ev); lat.push(performance.now() - s); left--; } }));
  report(what, n - left, performance.now() - t, lat);
};

console.log((await db.query("SELECT 'fsync ' || current_setting('fsync') || ', synchronous_commit ' || current_setting('synchronous_commit') AS s")).rows[0].s);
const people = [];
for (let i = 0; i < VIRAL; i++) people.push({ account: 1, user: "v" + i, post: "viral" });
for (const a of accounts.slice(1)) for (let i = 0; i < EACH; i++) people.push({ account: a, user: "o" + a + "_" + i, post: "p" });
people.sort(() => Math.random() - 0.5);

await timed("ingress: save comment", 8, people, (c, p) => ingest(c, now(), { account: p.account, kind: "comment", id: "c" + p.user, user: p.user, payload: { text: "pricing please", post: p.post }, at: now() }));
await drain("router: comment to queued DM", 8, people.length);

// Pretend every first DM went out, then have everyone answer within the same moment.
await db.query("UPDATE sends SET status='sent', started_at=$1, platform_message_id='d'||id WHERE kind='private_reply'", [now() - 60_000]);
await db.query("UPDATE runs SET status='waiting', step_index=2, wait_until=$1", [now() + HOUR]);
await db.query("INSERT INTO events (account_id,kind,platform_event_id,platform_user_id,payload,occurred_at,received_at,processed_at,outcome) SELECT s.account_id,'echo',s.platform_message_id,k.platform_user_id,'{}',$1,$1,$1,'known' FROM sends s JOIN runs r ON r.id=s.run_id JOIN contacts k ON k.id=r.contact_id", [now()]);
await db.query("ANALYZE");
await timed("ingress: save answer", 8, people, (c, p) => ingest(c, now(), { account: p.account, kind: "message", id: "m" + p.user, user: p.user, payload: { text: `${p.user}@example.com` }, at: now() }));
await drain("router: answer to queued link", 8, people.length);

const lat = [], t = performance.now(); let sent = 0;
await Promise.all(Array.from({ length: 60 }, async (_, w) => {
  const c = await connect();
  for (let miss = 0; miss < 400;) {
    // Most senders serve the viral account here; the rest walk the other accounts.
    const account = w < 48 ? 1 : accounts[1 + Math.floor(Math.random() * OTHERS)];
    const s0 = performance.now(), cand = await E.pick(c, account), s = cand && await E.claimSend(c, cand);
    if (!s) { miss++; await new Promise((r) => setTimeout(r, 5)); continue; }
    miss = 0; const claimed = performance.now() - s0;
    await new Promise((r) => setTimeout(r, 200));
    const s1 = performance.now(); await E.record(c, s, account, { result: "sent", mid: "l" + s.id, recipient: s.user });
    lat.push(claimed + performance.now() - s1); sent++;
  }
}));
report("sender: links (60 senders, 200 ms)", sent, performance.now() - t, lat);
await db.query("INSERT INTO events (account_id,kind,platform_event_id,platform_user_id,payload,occurred_at,received_at,processed_at,outcome) SELECT s.account_id,'echo',s.platform_message_id,k.platform_user_id,'{}',$1,$1,$1,'known' FROM sends s JOIN runs r ON r.id=s.run_id JOIN contacts k ON k.id=r.contact_id WHERE s.kind='dm' AND s.status='sent'", [now()]);
await db.query("ANALYZE");
for (const [name, q] of [["receipts", RECEIPTS], ["balance", BALANCE], ["checksum", CHECKSUM]]) { const s = performance.now(); const { rows } = await db.query(q); console.log(`self-check: ${name.padEnd(9)} ${(performance.now() - s).toFixed(0).padStart(5)} ms   ${name === "checksum" ? JSON.stringify(rows[0]) : rows.length + " problems"}`); }
const { rows: [n] } = await db.query("SELECT (SELECT count(*) FROM runs) runs, (SELECT count(*) FROM sends) sends, (SELECT count(*) FROM events) events, (SELECT count(*) FROM runs WHERE status='completed') completed");
console.log(JSON.stringify(n));
await Promise.all(conns.map((c) => c.end()));
if (!process.argv.includes("--keep")) await admin.query("DROP DATABASE sim_volume WITH (FORCE)");
await admin.end();
