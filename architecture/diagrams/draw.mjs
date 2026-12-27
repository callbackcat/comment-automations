// Draws the architecture charts with ascii-magic-art's drawing kit, in the style of its
// sequence-diagram, state-machine, er-diagram and architecture-map pieces.
//   npm install && npm run draw     writes images/*.png (light and dark) and charts.html
// The images need Chrome or Edge. Set CHROME to its path if it isn't found.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Grid } from "ascii-magic-art/lib/kit.js";
import { restyle } from "ascii-magic-art/runtime/glyphs.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Same colours as the library's diagram pieces.
const PAL = { 0: "#e6edf3", 1: "#8b949e", 2: "#484f58", 3: "#79c0ff", 4: "#7ee787", 5: "#ff7b72", 6: "#ffa657", 7: "#d2a8ff", 8: "#ffffff" };
const INK = "0", DIM = "1", RULE = "2", BLUE = "3", GREEN = "4", RED = "5", ORANGE = "6", VIOLET = "7", BRIGHT = "8";

const HEAD = { R: "▶", L: "◀", D: "▼", U: "▲" };
const JOIN = { LR: "─", DU: "│", DR: "╭", DL: "╮", RU: "╰", LU: "╯", DLR: "┬", LRU: "┴", DRU: "├", DLU: "┤", DLRU: "┼" };
const OPP = { L: "R", R: "L", U: "D", D: "U" };
const dir = (a, b) => (b[0] > a[0] ? "R" : b[0] < a[0] ? "L" : b[1] > a[1] ? "D" : "U");

class Chart extends Grid {
  constructor(cols, rows) { super(cols, rows); this.links = new Map(); }

  label(x, y, s, co = DIM) { this.text(x, y, s, co); }

  // Titled box. `lines` are strings or [string, colour].
  node(x, y, w, h, title, lines = [], co = INK, style = "round", tag = "") {
    this.fill(x, y, w, h, " ", INK);
    this.box(x, y, w, h, style, co);
    this.text(x + 2, y + 1, title, BRIGHT);
    if (tag) this.text(x + w - 2 - tag.length, y + 1, tag, co);
    lines.forEach((l, i) => { const [s, c] = Array.isArray(l) ? l : [l, DIM]; this.text(x + 2, y + 2 + i, s, c); });
  }

  // Orthogonal line through points. Lines that share cells merge into proper junctions.
  path(pts, { co = DIM, head = true, tail = "" } = {}) {
    const cells = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      let [x, y] = cells[cells.length - 1];
      const [tx, ty] = pts[i];
      if (x !== tx && y !== ty) throw new Error(`diagonal segment ${pts[i - 1]} to ${pts[i]}`);
      while (x !== tx || y !== ty) { x += Math.sign(tx - x); y += Math.sign(ty - y); cells.push([x, y]); }
    }
    cells.forEach((c, n) => {
      if (head && n === cells.length - 1) return this.set(c[0], c[1], HEAD[dir(cells[n - 1], c)], co);
      const key = c.join(), set = this.links.get(key) || new Set();
      if (n) set.add(OPP[dir(cells[n - 1], c)]);
      if (n < cells.length - 1) set.add(dir(c, cells[n + 1]));
      if (set.size === 1) set.add(OPP[[...set][0]]);
      this.links.set(key, set);
      this.set(c[0], c[1], JOIN[[...set].sort().join("")], co);
    });
    if (tail) this.set(pts[0][0], pts[0][1], tail, co);
  }
}

/* 1. Components ------------------------------------------------------------ */
function components() {
  const g = new Chart(112, 42);
  g.node(0, 1, 24, 31, "Instagram", ["«external»"], VIOLET);
  g.label(2, 5, "comments", INK); g.label(2, 6, "messages", INK); g.label(2, 7, "our own DMs (echoes)", INK);
  g.label(2, 26, "private replies", INK); g.label(2, 27, "DMs", INK); g.label(2, 28, "comment replies", INK);

  g.node(38, 1, 34, 6, "Webhook ingress", ["check signature", "save events", "return 200 in under 5 s"], BLUE, "round", "«process»");

  g.node(38, 9, 34, 23, "Worker", [], BLUE, "round", "«process»");
  g.node(40, 11, 30, 4, "Router", ["start or resume a run"], GREEN);
  g.node(40, 15, 30, 4, "Sweeper", ["deadlines, uncertain sends"], GREEN);
  g.node(40, 19, 30, 4, "Sender", ["recheck, pace, then send"], GREEN);
  g.node(40, 26, 30, 5, "Platform adapter", ["result: sent, rejected,", "retry later or unknown"], GREEN);

  g.node(0, 35, 24, 5, "Customer", ["builds automations", "reads the run log"], VIOLET, "round", "«actor»");
  g.node(38, 35, 34, 5, "Automation API", ["create, publish, disable", "stop all, run log"], BLUE, "round", "«existing app»");

  g.node(88, 1, 24, 39, "Postgres", ["state and queues"], ORANGE, "double");
  const table = (y, name, note) => { g.label(91, y, name, BRIGHT); g.label(91, y + 1, note); };
  table(5, "events", "queue: incoming");
  table(12, "contacts", "one lock per person");
  table(16, "runs", "timer: wait_until");
  table(20, "sends", "queue: outgoing");
  table(24, "account_limits", "pace and pause");
  table(33, "automations", "on or off, priority");
  table(36, "automation_versions", "never edited");

  g.path([[24, 5], [37, 5]], { co: VIOLET }); g.label(26, 4, "webhooks", INK);
  g.path([[72, 5], [87, 5]], { co: BLUE }); g.label(74, 4, "INSERT", INK);
  for (const y of [13, 17, 21]) g.path([[71, y], [87, y]], { co: GREEN, tail: "◀" });
  g.set(70, 13, "─", GREEN); g.set(70, 17, "─", GREEN); g.set(70, 21, "─", GREEN);
  for (const y of [13, 17, 21]) { g.set(71, y, "─", GREEN); g.set(70, y, "◀", GREEN); }
  g.label(73, 12, "short locked", INK); g.label(73, 14, "transactions", INK);
  g.path([[54, 23], [54, 25]], { co: GREEN });
  g.label(57, 24, "after commit", INK);
  g.path([[39, 28], [24, 28]], { co: GREEN }); g.label(26, 27, "HTTPS", INK);
  g.path([[24, 37], [37, 37]], { co: VIOLET });
  g.path([[72, 37], [87, 37]], { co: BLUE }); g.label(74, 36, "versions", INK);
  g.label(0, 41, "Rule: no database lock is ever held while Instagram is being called.", ORANGE);
  return g;
}

/* 2. Data model ------------------------------------------------------------ */
function dataModel() {
  const g = new Chart(112, 46);
  const cls = (x, y, w, name, tag, fields, uniques) => {
    const h = fields.length + uniques.length + 4 + (uniques.length ? 1 : 0);
    g.box(x, y, w, h, "round", BLUE);
    g.text(x + 2, y + 1, name, BRIGHT); if (tag) g.text(x + w - 2 - tag.length, y + 1, tag, ORANGE);
    const rule = (ry) => { g.hline(x + 1, x + w - 2, ry, "─", BLUE); g.set(x, ry, "├", BLUE); g.set(x + w - 1, ry, "┤", BLUE); };
    rule(y + 2);
    fields.forEach((f, i) => {
      const key = /^(PK|FK) /.exec(f)?.[1];
      g.text(x + 2, y + 3 + i, key || "  ", key === "PK" ? ORANGE : VIOLET);
      g.text(x + 5, y + 3 + i, f.replace(/^(PK|FK) /, ""), INK);
    });
    if (uniques.length) { rule(y + 3 + fields.length); uniques.forEach((u, i) => g.text(x + 2, y + 4 + fields.length + i, u, GREEN)); }
    return y + h - 1;
  };
  const W = 30, A = 0, B = 41, C = 82;
  cls(A, 1, W, "automations", "", ["PK id", "FK account_id", "status", "FK live_version_id", "priority"], []);
  cls(A, 14, W, "automation_versions", "", ["PK id", "FK automation_id", "version", "trigger   jsonb", "steps     jsonb"], ["unique automation, version"]);
  cls(A, 30, W, "account_limits", "", ["PK account_id", "next_private_reply_at", "next_lookup_at", "paused_until", "paused_reason"], []);
  cls(B, 1, W, "runs", "timer", ["PK id", "FK automation_id", "FK version_id", "FK contact_id     nullable", "FK trigger_event_id", "post_id", "status", "step_index", "context   jsonb", "invalid_answers", "wait_until", "finish_reason"], ["unique trigger_event_id", "unique contact_id if live"]);
  cls(B, 23, W, "sends", "queue", ["PK id", "FK run_id", "step_index", "attempt", "kind", "payload   jsonb", "status", "send_after", "expires_at", "started_at", "platform_message_id", "error_code"], ["unique run, step, attempt"]);
  cls(C, 1, W, "events", "queue", ["PK id", "account_id", "platform_user_id", "kind", "platform_event_id", "payload   jsonb", "occurred_at", "next_attempt_at", "attempts", "processed_at", "outcome"], ["unique account, kind,", "       platform_event_id"]);
  cls(C, 24, W, "contacts", "lock", ["PK id", "account_id", "platform_user_id", "last_inbound_at", "opted_out_at"], ["unique account,", "       platform_user_id"]);

  g.path([[15, 10], [15, 13]], { head: false }); g.label(17, 10, "1"); g.label(17, 13, "*");
  g.path([[30, 18], [35, 18], [35, 6], [40, 6]], { head: false }); g.label(31, 17, "1"); g.label(39, 5, "*");
  g.path([[56, 20], [56, 22]], { head: false }); g.label(58, 20, "1"); g.label(58, 22, "*");
  g.path([[71, 7], [81, 7]], { head: false }); g.label(72, 6, "0..1"); g.label(80, 6, "1");
  g.path([[71, 13], [76, 13], [76, 28], [81, 28]], { head: false }); g.label(72, 12, "*"); g.label(78, 27, "0..1");

  g.label(A, 40, "live = active or waiting", GREEN);
  g.label(A, 41, "nullable = some ad comments", DIM);
  g.label(A, 42, "           arrive without an ID", DIM);
  g.label(C, 38, "account_id points at the", DIM);
  g.label(C, 39, "product's existing accounts", DIM);
  return g;
}

/* 3. States ---------------------------------------------------------------- */
function states() {
  const g = new Chart(112, 47);
  const st = (x, y, w, name, co, end = false, h = 3) => {
    g.fill(x, y, w, h, " ", INK);
    g.box(x, y, w, h, end ? "double" : "round", co);
    g.text(x + Math.floor((w - name.length) / 2), y + (h - 1) / 2, name, BRIGHT);
  };
  g.label(0, 0, "RUN: one person going through one automation", ORANGE);
  st(10, 4, 38, "active", BLUE, false, 5); st(68, 4, 40, "waiting", ORANGE, false, 5);
  g.label(0, 6, "●", BRIGHT); g.path([[2, 6], [9, 6]]); g.label(0, 4, "trigger");
  g.path([[48, 5], [67, 5]]); g.label(50, 4, "question sent", INK);
  g.path([[67, 7], [48, 7]]); g.label(50, 8, "valid answer", INK);
  g.path([[80, 3], [80, 2], [96, 2], [96, 3]]); g.label(77, 1, "invalid answer: ask again", INK);

  st(0, 18, 18, "completed", GREEN, true); st(23, 18, 18, "failed", RED, true); st(47, 18, 18, "cancelled", DIM, true);
  st(70, 18, 18, "unanswered", DIM, true); st(94, 18, 18, "superseded", DIM, true);
  g.path([[14, 9], [14, 17]]); g.path([[30, 9], [30, 17]]);
  g.path([[44, 9], [44, 13], [53, 13], [53, 17]]); g.path([[72, 9], [72, 13], [60, 13], [60, 17]]);
  g.path([[82, 9], [82, 17]]); g.path([[102, 9], [102, 17]]);
  g.label(1, 14, "last step", INK); g.label(1, 15, "sent", INK);
  g.label(16, 13, "send refused,", INK); g.label(16, 14, "too late, or", INK); g.label(16, 15, "unconfirmed", INK);
  g.label(46, 11, "stop all, opted out", INK);
  g.label(84, 13, "deadline, or", INK); g.label(84, 14, "3 invalid", INK); g.label(84, 15, "answers", INK);
  g.label(104, 14, "newer", INK); g.label(104, 15, "trigger", INK);

  g.hline(0, 111, 23, "─", RULE);
  g.label(0, 25, "SEND: one message going out", ORANGE);
  st(10, 31, 18, "queued", BLUE); st(48, 30, 18, "sending", ORANGE, false, 5);
  st(88, 27, 18, "sent", GREEN, true); st(88, 33, 18, "rejected", RED, true); st(88, 41, 18, "unknown", VIOLET);
  st(10, 41, 18, "cancelled", DIM, true);
  g.label(0, 32, "●", BRIGHT); g.path([[2, 32], [9, 32]]);
  g.path([[28, 32], [47, 32]]); g.label(29, 31, "commit, then call", INK);
  g.path([[57, 29], [57, 28], [19, 28], [19, 30]]); g.label(25, 27, "rate limited: surely not sent", INK);
  g.path([[66, 31], [77, 31], [77, 28], [87, 28]]); g.label(79, 27, "ID back", INK);
  g.path([[66, 33], [77, 33], [77, 34], [87, 34]]); g.label(79, 33, "refused", INK);
  g.path([[57, 35], [57, 42], [87, 42]]); g.label(60, 40, "crash, timeout or", INK); g.label(60, 41, "unclear error", INK);
  g.path([[106, 42], [110, 42], [110, 28], [106, 28]], { co: VIOLET }); g.label(92, 38, "echo or lookup", INK); g.label(92, 39, "finds the message", INK);
  g.path([[19, 34], [19, 40]]); g.label(21, 36, "no longer needed", INK); g.label(21, 37, "or window closed", INK);
  g.label(0, 46, "Rule: unknown never goes back to queued. A resend is a new row, allowed once, for the link only.", ORANGE);
  return g;
}

/* sequence helpers --------------------------------------------------------- */
function lanes(g, y0, y1, defs) {
  const X = {};
  for (const [id, x, name, co] of defs) {
    X[id] = x;
    const w = name.length + 4, l = x - Math.floor(w / 2);
    g.vline(x, y0 + 3, y1, "┆", RULE);
    g.box(l, y0, w, 3, "round", co); g.text(l + 2, y0 + 1, name, BRIGHT);
  }
  // Label sits above the arrow, centred between the two lanes, unless `at` pins it.
  const msg = (y, a, b, s, { co = INK, dashed = false, at } = {}) => {
    const x0 = X[a], x1 = X[b], right = x1 > x0, lo = Math.min(x0, x1), hi = Math.max(x0, x1);
    g.hline(lo + 1, hi - 1, y, dashed ? "╌" : "─", co);
    g.set(right ? hi - 1 : lo + 1, y, right ? "▶" : "◀", co);
    g.set(x0, y, right ? "├" : "┤", co);
    g.text(at ?? Math.max(lo + 2, Math.floor((lo + hi - s.length) / 2) + 1), y - 1, s, co === DIM ? DIM : INK);
  };
  return { X, msg };
}
const band = (g, y, s, co = ORANGE) => { g.hline(0, g.cols - 1, y, "─", RULE); g.text(2, y, ` ${s} `, co); };

/* 4. Sequence: the pricing example ----------------------------------------- */
function happyPath() {
  const g = new Chart(112, 50);
  const { msg } = lanes(g, 0, 49, [["ig", 9, "Instagram", VIOLET], ["in", 36, "Ingress", BLUE], ["db", 62, "Postgres", ORANGE], ["w", 104, "Worker", GREEN]]);
  band(g, 4, "1  Someone comments \"pricing\"");
  msg(7, "ig", "in", "comment webhook", { co: VIOLET });
  msg(9, "in", "db", "save event", { co: BLUE });
  msg(10, "in", "ig", "200 OK", { co: DIM, dashed: true });
  msg(13, "w", "db", "lock contact: create run, queue first DM", { co: GREEN });
  band(g, 15, "2  First DM, then the public reply");
  msg(18, "w", "db", "lock contact: recheck, mark it sending", { co: GREEN });
  msg(20, "w", "ig", "private reply: \"What's your email?\"", { co: GREEN, at: 66 });
  msg(22, "ig", "w", "message ID", { co: DIM, dashed: true, at: 80 });
  msg(24, "w", "db", "run = waiting 7 days, queue public reply", { co: GREEN });
  msg(26, "w", "ig", "comment reply: \"Sent you a DM!\"", { co: GREEN, at: 66 });
  msg(28, "w", "db", "mark the public reply sent", { co: GREEN });
  band(g, 30, "3  Waiting: one database row, nothing running", DIM);
  band(g, 32, "4  The person answers");
  msg(35, "ig", "in", "\"it's ana@example.com\"", { co: VIOLET });
  msg(37, "in", "db", "save event", { co: BLUE });
  msg(39, "w", "db", "lock contact: save email, queue link", { co: GREEN });
  msg(41, "w", "db", "lock contact: recheck, mark it sending", { co: GREEN });
  msg(43, "w", "ig", "DM with the link", { co: GREEN, at: 76 });
  msg(45, "ig", "w", "message ID", { co: DIM, dashed: true, at: 80 });
  msg(47, "w", "db", "mark sent, run = completed", { co: GREEN });
  return g;
}

/* 5. Sequence: the two hardest failures ------------------------------------ */
function failures() {
  const g = new Chart(112, 51);
  g.label(0, 0, "A. THE WORKER CRASHES AFTER INSTAGRAM ACCEPTED THE LINK", ORANGE);
  const a = lanes(g, 2, 30, [["ig", 9, "Instagram", VIOLET], ["db", 58, "Postgres", ORANGE], ["w", 103, "Worker", GREEN]]);
  a.msg(7, "w", "db", "lock contact: recheck, mark it sending", { co: GREEN });
  a.msg(9, "w", "ig", "DM with the link", { co: GREEN, at: 74 });
  g.text(94, 11, "✗ crash, ID lost", RED);
  band(g, 13, "usually: the echo settles it", GREEN);
  a.msg(16, "ig", "db", "echo of our own DM, saved by ingress", { co: VIOLET });
  a.msg(18, "w", "db", "same contact and text: mark sent", { co: GREEN });
  band(g, 20, "otherwise: no echo after 2 minutes", RED);
  a.msg(23, "w", "ig", "mark it unknown, look up the conversation", { co: GREEN, at: 61 });
  a.msg(25, "w", "db", "if found: mark sent", { co: GREEN });
  a.msg(27, "w", "db", "if no message: queue it once more", { co: GREEN });
  a.msg(29, "w", "db", "if lookup failed: try again later", { co: RED });

  g.hline(0, 111, 32, "═", RULE);
  g.label(0, 34, "B. THE ANSWER ARRIVES JUST AS THE DEADLINE PASSES", ORANGE);
  const b = lanes(g, 36, 50, [["r", 14, "Router", GREEN], ["db", 58, "Postgres", ORANGE], ["s", 103, "Sweeper", GREEN]]);
  b.msg(41, "r", "db", "lock contact", { co: GREEN });
  b.msg(43, "s", "db", "lock contact: has to wait", { co: RED });
  b.msg(45, "r", "db", "save email, queue link, commit", { co: GREEN });
  b.msg(47, "db", "s", "lock granted", { co: DIM, dashed: true });
  b.msg(49, "s", "db", "run is no longer waiting: do nothing", { co: GREEN });
  return g;
}

/* 6. Fun stuff: typos and missed words -------------------------------------- */
function typos() {
  const g = new Chart(112, 41);
  const person = (x, y, co) => { g.text(x + 1, y, "o", co); g.text(x, y + 1, "/|\\", co); g.text(x, y + 2, "/ \\", co); };
  const bubble = (x, y, lines, co) => {
    const w = Math.max(...lines.map((l) => l.length)) + 4;
    g.box(x, y, w, lines.length + 2, "round", co); lines.forEach((l, i) => g.text(x + 2, y + 1 + i, l, BRIGHT));
    g.set(x + 3, y + lines.length + 1, "┬", co);
  };
  // Two words, one tile per letter, with a mark between them for same or different.
  const compare = (y, a, b, note, co) => {
    const X = 36, n = Math.max(a.length, b.length);
    g.label(X - 9, y + 1, "keyword"); g.label(X - 9, y + 5, "comment");
    for (let i = 0; i < n; i++) {
      const p = a[i] ?? " ", q = b[i] ?? " ", ok = p === q, c = ok ? RULE : RED;
      g.box(X + i * 5, y, 5, 3, "round", c); g.text(X + 2 + i * 5, y + 1, p, ok ? INK : RED);
      g.text(X + 2 + i * 5, y + 3, ok ? "=" : "✗", ok ? GREEN : RED);
      g.box(X + i * 5, y + 4, 5, 3, "round", c); g.text(X + 2 + i * 5, y + 5, q === " " ? "·" : q, ok ? INK : RED);
    }
    g.text(X + n * 5 + 2, y + 3, note, co);
  };

  g.label(0, 0, "PEOPLE TYPE THE WAY THEY SPEAK", ORANGE);
  bubble(0, 5, ["prisin pls!!"], VIOLET); person(2, 8, VIOLET);
  compare(2, "pricing", "prisin", "2 letters off, too far", RED);
  g.path([[53, 10], [53, 12]], { co: ORANGE }); g.label(56, 11, "say it out loud, soft c sounds like s", ORANGE);
  compare(13, "prising", "prisin", "1 letter off, close enough", GREEN);
  g.path([[86, 17], [86, 19]], { co: GREEN });
  g.box(75, 20, 24, 5, "round", GREEN); g.line(76, 21, 86, 23, "╲", GREEN); g.line(97, 21, 87, 23, "╱", GREEN);
  g.fill(76, 21, 22, 3, " "); g.text(77, 21, "╲__", GREEN); g.text(94, 21, "__╱", GREEN); g.text(80, 22, "╲____________╱", GREEN); g.text(83, 23, "DM sent!", BRIGHT);

  g.hline(0, 111, 26, "─", RULE);
  g.label(0, 28, "SOME WORDS ARE JUST DIFFERENT", ORANGE);
  bubble(0, 30, ["price?"], VIOLET); person(2, 33, VIOLET);
  bubble(13, 32, ["PRICE"], VIOLET); person(15, 35, VIOLET);
  g.path([[24, 34], [31, 34]], { co: VIOLET });
  g.box(33, 30, 37, 8, "round", BLUE); g.text(35, 31, "comments that didn't match", BRIGHT);
  [["price", 14], ["cost", 5], ["how much", 3]].forEach(([w, n], i) => { g.text(35, 33 + i, w, INK); g.text(45, 33 + i, "█".repeat(n), i ? BLUE : ORANGE); g.text(46 + n, 33 + i, String(n), DIM); });
  g.path([[70, 34], [75, 34]], { co: BLUE });
  g.box(77, 30, 35, 8, "round", GREEN); g.text(79, 31, "14 people wrote \"price\"", BRIGHT); g.text(79, 32, "and got nothing.", BRIGHT);
  g.box(79, 34, 10, 3, "round", GREEN); g.text(81, 35, "Add it", GREEN); g.box(91, 34, 8, 3, "round", DIM); g.text(93, 35, "Skip", DIM);
  g.label(0, 40, "Numbers are made up for the example.", DIM);
  const f = g.frame(); // the library's halftone look, for the bars only
  return { frame: () => restyle(f, PAL, { look: "dots", lift: false }) };
}

/* 7. Self check -------------------------------------------------------------- */
function selfCheck() {
  const g = new Chart(112, 34);
  g.label(0, 0, "CROSS OFF EVERY DM WHEN INSTAGRAM REPORTS IT", ORANGE);
  g.node(0, 2, 26, 7, "Instagram reports", ["", ["DM to Ana", INK], ["DM to Ben", INK], ["nothing for Cleo", DIM]], VIOLET);
  g.node(35, 2, 34, 7, "Our list of sent DMs", [], BLUE);
  [["DM to Ana", 1], ["DM to Ben", 1], ["DM to Cleo", 0]].forEach(([who, ok], i) => {
    g.text(37, 5 + i, ok ? "✓" : "?", ok ? GREEN : ORANGE); g.text(40, 5 + i, who, ok ? DIM : BRIGHT); g.text(54, 5 + i, ok ? "crossed off" : "still open", ok ? GREEN : ORANGE);
    if (ok) g.path([[27, 5 + i], [33, 5 + i]], { co: VIOLET });
  });
  g.path([[70, 7], [76, 7]], { co: ORANGE });
  g.node(78, 2, 34, 7, "Left after 5 minutes", ["", "", "", ["DM to Cleo", ORANGE]], ORANGE);
  g.path([[95, 9], [95, 10]], { co: ORANGE });
  g.node(78, 11, 34, 8, "Ask Instagram for it", ["", "One message by its ID,", "not thousands to compare."], BLUE);
  g.path([[77, 12], [70, 12]], { co: GREEN }); g.path([[77, 17], [70, 17]], { co: RED });
  g.node(35, 11, 34, 4, "It's there", [["Lost report. Cross it off.", GREEN]], GREEN);
  g.node(35, 15, 34, 4, "It isn't", [["A person checks. No resend.", RED]], RED);

  g.hline(0, 111, 21, "─", RULE);
  g.label(0, 23, "A REPORT THAT ISN'T ON THE LIST", ORANGE);
  g.node(0, 25, 26, 8, "Instagram reports", ["", ["DM to Dan", INK]], VIOLET);
  g.path([[27, 28], [33, 28]], { co: VIOLET });
  g.node(35, 25, 34, 8, "Were we sending one like it?", ["", "Same person, time and text,", "but we never got its ID."], BLUE);
  g.path([[70, 26], [76, 26]], { co: GREEN }); g.path([[70, 31], [76, 31]], { co: DIM });
  g.node(78, 25, 34, 4, "Yes", [["We crashed. Mark it sent.", GREEN]], GREEN);
  g.node(78, 29, 34, 4, "No", ["Probably typed by hand."], DIM);
  return g;
}

/* output -------------------------------------------------------------------- */
const CHARTS = [
  ["1-components", "Components", components],
  ["2-data-model", "Data model", dataModel],
  ["3-states", "Run and send states", states],
  ["4-pricing-sequence", "Sequence: the \"pricing\" example", happyPath],
  ["5-failure-sequences", "Sequence: the two hardest failures", failures],
  ["6-typos", "Fun stuff: typos and missed words", typos],
  ["7-self-check", "Did we send everything?", selfCheck],
];
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function html(frame) {
  const C = frame.color.split("\n");
  return frame.text.split("\n").map((row, y) => {
    let out = "", key = null, buf = "";
    const flush = () => { if (buf) out += key && key !== " " ? `<i class="c${key}">${esc(buf)}</i>` : esc(buf); buf = ""; };
    [...row].forEach((ch, x) => { const k = ch === " " ? key : C[y][x]; if (k !== key) { flush(); key = k; } buf += ch; });
    flush();
    return out;
  }).join("\n");
}
// Light and dark images, in the same colours as the web page.
const THEMES = {
  light: { bg: "#ffffff", line: "#d5dde5", c: { 0: "#17212b", 1: "#5b6875", 2: "#c3ced8", 3: "#1f5fa8", 4: "#1c7a45", 5: "#c0362c", 6: "#a85a08", 7: "#7446b0", 8: "#17212b" } },
  dark: { bg: "#141c24", line: "#2b3742", c: { 0: "#e3eaf1", 1: "#93a1af", 2: "#3d4c5a", 3: "#79c0ff", 4: "#7ee787", 5: "#ff7b72", 6: "#ffa657", 7: "#d2a8ff", 8: "#e3eaf1" } },
};
const BROWSER = [process.env.CHROME, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && fs.existsSync(p));
if (!BROWSER) throw new Error("Chrome or Edge not found. Set CHROME to its path.");
const IMAGES = path.join(HERE, "images"), TMP = fs.mkdtempSync(path.join(os.tmpdir(), "charts-"));
fs.mkdirSync(IMAGES, { recursive: true });
const CELL_W = 8, CELL_H = 16, PAD = 24;
function image(file, frame) {
  const rows = html(frame).replace(/^(\s*\n)+/, "").trimEnd().replace(/[✗✘✓]/g, "<b>$&</b>").split("\n");
  const cols = Math.max(...frame.text.split("\n").map((l) => [...l.trimEnd()].length));
  const w = cols * CELL_W + 2 * PAD, h = rows.length * CELL_H + 2 * PAD;
  for (const [name, t] of Object.entries(THEMES)) {
    const page = path.join(TMP, `${file}-${name}.html`);
    // Cascadia Mono is 0.5859em wide, so this size makes every character exactly one cell.
    fs.writeFileSync(page, `<!DOCTYPE html><meta charset="utf-8"><style>*{box-sizing:border-box}html,body{margin:0;overflow:hidden}
pre{margin:0;width:${w}px;height:${h}px;padding:${PAD - 1}px;border:1px solid ${t.line};border-radius:8px;background:${t.bg};color:${t.c[0]};font:${CELL_W / 0.5859375}px/${CELL_H}px "Cascadia Mono",Consolas,Menlo,"DejaVu Sans Mono",monospace;font-variant-ligatures:none}
i{font-style:normal}b{display:inline-block;width:${CELL_W}px;height:${CELL_H}px;vertical-align:top;font-weight:inherit}.c8{font-weight:600}${Object.entries(t.c).map(([k, v]) => `.c${k}{color:${v}}`).join("")}</style><pre>${rows.join("\n")}</pre>`);
    execFileSync(BROWSER, ["--headless=new", "--disable-gpu", "--disable-lcd-text", "--hide-scrollbars", "--force-device-scale-factor=2", "--default-background-color=00000000",
      `--user-data-dir=${path.join(TMP, "profile")}`, `--window-size=${w},${h}`, `--screenshot=${path.join(IMAGES, `${file}-${name}.png`)}`, "file:///" + page.replace(/\\/g, "/")], { stdio: "ignore" });
  }
}

let body = "";
for (const [file, title, make] of CHARTS) {
  const f = make().frame();
  image(file, f);
  body += `<section id="${file}"><h2>${esc(title)}</h2><pre>${html(f)}</pre></section>\n`;
}
fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
const css = Object.entries(PAL).map(([k, v]) => `.c${k}{color:${v}}`).join("");
fs.writeFileSync(path.join(HERE, "charts.html"), `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Comment automation: architecture charts</title>
<style>body{margin:0;background:#0d1117;color:#e6edf3;font-family:"Cascadia Mono",Consolas,Menlo,"DejaVu Sans Mono",monospace}
section{padding:24px 28px}h2{font-size:15px;font-weight:600;margin:0 0 14px}pre{margin:0;font:13px/1.25 "Cascadia Mono",Consolas,Menlo,"DejaVu Sans Mono",monospace;overflow-x:auto}i{font-style:normal}${css}</style></head>
<body>
${body}</body></html>
`);
console.log(CHARTS.map(([f]) => f).join("\n"));
