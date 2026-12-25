// node run.mjs --seeds=20 --procs=14 --designs=submitted,reviewed [--faults=a,b] [--out=file.json]
// Every scenario gets its own database, cloned from a template, so runs never touch each other.
import { fork } from "node:child_process";
import fs from "node:fs";
import pg from "pg";
import { SCHEMA } from "./engine.mjs";
import { simulate, DESIGNS, FAULTS } from "./sim.mjs";

const HOST = process.env.SIM_PG ?? "postgres://postgres@127.0.0.1:55439";
const MUTANTS = {
  noSupersedeCancel: { supersedeCancels: false },
  noSupersedeCancelNoRecheck: { supersedeCancels: false, recheckRun: false },
  noRetryCancel: { answerCancelsRetry: false, recheckStep: false },
  noStopCheck: { recheckPending: false },
  noContactLockOnSend: { claimLocksContact: false },
  heldStaysPending: { ...DESIGNS.submitted, publicSide: false, settleHeld: false },
};
export const design = (n) => DESIGNS[n] ?? { ...DESIGNS.reviewed, ...MUTANTS[n] };

if (process.send) {
  process.on("message", async (job) => {
    const admin = new pg.Client({ connectionString: `${HOST}/postgres` }); await admin.connect();
    const db = `sim_${process.pid}_${job.n}`;
    try {
      await admin.query("SELECT pg_advisory_lock(1)"); await admin.query(`CREATE DATABASE ${db} TEMPLATE sim_tpl`); await admin.query("SELECT pg_advisory_unlock(1)");
      const r = await simulate({ url: `${HOST}/${db}`, seed: job.seed, fault: job.fault, cfg: design(job.design) });
      await admin.query(`DROP DATABASE ${db} WITH (FORCE)`);
      process.send({ ...r, design: job.design });
    } catch (e) { process.send({ design: job.design, fault: job.fault, seed: job.seed, broken: e.stack }); }
    await admin.end();
  });
  process.send("ready");
} else {
  const arg = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")));
  const seeds = Number(arg.seeds ?? 5), procs = Number(arg.procs ?? 12), first = Number(arg.first ?? 1);
  const admin = new pg.Client({ connectionString: `${HOST}/postgres` }); await admin.connect();
  await admin.query("DROP DATABASE IF EXISTS sim_tpl WITH (FORCE)"); await admin.query("CREATE DATABASE sim_tpl"); await admin.end();
  const t = new pg.Client({ connectionString: `${HOST}/sim_tpl` }); await t.connect(); await t.query(SCHEMA); await t.end();
  const jobs = []; let n = 0;
  for (let s = 0; s < seeds; s++) for (const fault of (arg.faults ?? Object.keys(FAULTS).join()).split(",")) for (const d of (arg.designs ?? "submitted,reviewed").split(",")) jobs.push({ n: n++, seed: first + s, fault, design: d });
  const out = [], total = jobs.length, t0 = Date.now();
  await Promise.all(Array.from({ length: Math.min(procs, total) }, () => new Promise((done) => {
    const p = fork(process.argv[1], { env: { ...process.env, NODE_NO_WARNINGS: "1" } });
    p.on("message", (m) => {
      if (m !== "ready") { out.push(m); if (out.length % 50 === 0) console.error(`${out.length}/${total} ${Math.round((Date.now() - t0) / 1000)}s`); }
      const j = jobs.shift(); if (j) p.send(j); else { p.kill(); done(); }
    });
  })));
  if (arg.out) fs.writeFileSync(arg.out, JSON.stringify(out));
  const pct = (a, q) => { a.sort((x, y) => x - y); return a.length ? Math.round(a[Math.min(a.length - 1, Math.floor(a.length * q))]) : 0; };
  const sum = (l, f) => l.reduce((x, y) => x + f(y), 0);
  console.log(`${total} scenarios, ${sum(out, (r) => r.runs ?? 0)} runs, ${Math.round((Date.now() - t0) / 1000)}s`);
  for (const d of new Set(out.map((r) => r.design))) {
    console.log(`\n== ${d}\nfault          runs  broken-rules  no-link  dup-links  asked-twice  answer>link p50/95/max  comment>DM p50/95/max  no-public  receipts balance checksum-off  crashes uniq 429`);
    for (const f of new Set(out.map((r) => r.fault))) {
      const l = out.filter((r) => r.design === d && r.fault === f && !r.broken), w = l.flatMap((r) => r.waits), a = l.flatMap((r) => r.askWaits);
      if (l.length) console.log(f.padEnd(14), String(sum(l, (r) => r.runs)).padStart(5), String(sum(l, (r) => r.bad.length)).padStart(10), String(sum(l, (r) => r.answeredNoLink)).padStart(10), String(sum(l, (r) => r.duplicateLinks)).padStart(10), String(sum(l, (r) => r.askedTwice)).padStart(10), `${pct(w, .5)}/${pct(w, .95)}/${pct(w, 1)}`.padStart(21), `${pct(a, .5)}/${pct(a, .95)}/${pct(a, 1)}`.padStart(21), String(sum(l, (r) => r.publicMissing)).padStart(9), String(sum(l, (r) => r.audit.receipts.length)).padStart(8), String(sum(l, (r) => r.audit.balance)).padStart(7), String(sum(l, (r) => r.audit.checksum ? 0 : 1)).padStart(9), String(sum(l, (r) => r.stats.crashes)).padStart(10), String(sum(l, (r) => r.stats.uniqueErrors)).padStart(5), String(sum(l, (r) => r.stats.lookup429)).padStart(4));
    }
    const rules = {}; for (const r of out.filter((x) => x.design === d && !x.broken)) for (const b of r.bad) (rules[b.rule] ??= []).push(`${r.fault}#${r.seed} ${b.detail}`);
    for (const [k, v] of Object.entries(rules)) console.log(`  ! ${k}: ${v.length}   e.g. ${String(v[0]).slice(0, 420)}`);
    const why = {}; for (const r of out.filter((x) => x.design === d && !x.broken)) for (const [k, v] of Object.entries(r.why)) why[k] = (why[k] ?? 0) + v;
    console.log("  answered but got no link, by reason:", JSON.stringify(why), " sent after STOP had arrived:", sum(out.filter((x) => x.design === d && !x.broken), (r) => r.afterStopArrived), " same, commenter ID unknown:", sum(out.filter((x) => x.design === d && !x.broken), (r) => r.stopUnknownId));
    const rec = {}; for (const r of out.filter((x) => x.design === d && !x.broken)) for (const c of r.audit.receipts) rec[c] = (rec[c] ?? 0) + 1;
    if (Object.keys(rec).length) console.log("  receipts flagged:", JSON.stringify(rec));
  }
  const broken = out.filter((r) => r.broken); if (broken.length) console.log("\nharness failures:", broken.length, broken[0].broken);
}
