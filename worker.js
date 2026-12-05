/* WIYAK Fleet — Cloudflare Worker (API) + the app itself (files in /public).
   Bindings (set in wrangler.toml): DB = D1 database, MEDIA = R2 bucket, ASSETS = the app files.
   The first person to open the app on a brand-new database creates the management (admin) account. */

const INSPECTION_KEEP_DAYS = 30;   // morning-inspection photos/videos are deleted after this many days (report photos are kept)
const PHOTO_MAX = 1_600_000, VIDEO_MAX = 30 * 1048576, VIDEO_SEC = 60, AUDIO_MAX = 4 * 1048576;   // voice notes: up to 60 s
const DEFAULT_HELP = "1845555";   // "Hold: call for help" number (change it under More)
const DEFAULT_SHIFTS = ["5:00 AM", "10:00 AM", "12:00 PM"];
const DEFAULT_CONTACTS = [{ name: "Riyad Abubacker (Management)", phone: "+96556647324" }, { name: "Enoch (Management)", phone: "+96555177826" },
  { name: "Asif (Management)", phone: "+96551690379" }, { name: "Solo (Management)", phone: "+96541017319" }];
const ROLES = ["driver", "pumc", "garage", "admin"];
const ROLE_LABEL = { driver: "Driver", pumc: "PUMC", garage: "Garage", admin: "Management" };
const WIPE_DAYS = 3;                        // "delete everything" only for accounts younger than this (test accounts)
const ROOM_MAX = 1500, ROOM_WORDS = 250;   // Management Room: per message
const MOTIV_MAX = 1200;                     // Driver's Corner: longest daily motivation (characters)
// Driver's Corner translations (Cloudflare Workers AI, model m2m100). Add more by code, e.g. ur (Urdu), bn (Bengali), ne (Nepali)
const LANGS = { en: "English", ar: "العربية", hi: "हिन्दी", ml: "മലയാളം", ta: "தமிழ்", si: "සිංහල" };
const dayStart = () => Date.parse(kwDay() + "T00:00:00+03:00");
const CHECK_LABELS = [["dash", "Dashboard warning lights"], ["ac", "AC"], ["lights", "Lights & indicators"], ["audio", "Bluetooth & radio"], ["tyres", "Tyres"], ["body", "Body damage"], ["clean", "Cleanliness"]];
const START_REASONS = { dash: ["warning", "Dashboard warning signs"], ac: ["ac", "AC smell / not cooling"], bt: ["electrical", "Bluetooth not connecting"], other: ["other", "Other"] };
const CATS = {                       // report categories; block:false = the car stays "fit" (e.g. low fuel)
  ac: { label: "AC (smell / not cooling)", block: true }, brakes: { label: "Brakes", block: true },
  suspension: { label: "Suspension / steering", block: true }, tyre: { label: "Tyre / puncture", block: true },
  accident: { label: "Accident / body damage", block: true }, warning: { label: "Dashboard warning light", block: true },
  engine: { label: "Engine / gearbox", block: true }, electrical: { label: "Lights / Bluetooth / radio", block: true },
  fuel: { label: "Low fuel", block: false }, other: { label: "Other", block: true }
};
const STATUS = {
  fit: "Fit for use", reported: "Not fit – reported by driver", acknowledged: "PUMC notified – returning",
  pumc_hold: "At PUMC – awaiting garage", sent_garage: "Sent to garage", in_garage: "In garage",
  returned: "Repaired – back at PUMC", retired: "Removed from fleet"
};
/* who may move a car from which status to which */
const ACTIONS = {
  ack:         { roles: ["pumc", "admin"],   from: ["reported"], to: "acknowledged", label: "Acknowledged: return to PUMC" },   // driver said it's drivable
  help:        { roles: ["pumc", "admin"],   from: ["reported"], to: "acknowledged", label: "Hold: call for help" },            // driver said it's NOT safe
  arrived:     { roles: ["pumc", "admin"],   from: ["reported", "acknowledged"], to: "pumc_hold", label: "Car back at PUMC" },
  send_garage: { roles: ["pumc", "admin"],   from: ["reported", "acknowledged", "pumc_hold", "returned"], to: "sent_garage", label: "Sent to garage" },
  receive:     { roles: ["garage", "admin"], from: ["sent_garage"], to: "in_garage", label: "Received at garage" },
  repaired:    { roles: ["garage", "admin"], from: ["in_garage"], to: "fit", label: "Repaired – returned to PUMC, fit for use" },   // garage's return makes the car fit; PUMC can still hold it
  fit:         { roles: ["pumc", "admin"],   from: ["reported", "pumc_hold", "returned"], to: "fit", label: "Checked – fit for use" },   // not while waiting for the car to come back
  hold:        { roles: ["pumc", "admin"],   from: ["fit"], to: "pumc_hold", label: "Held at PUMC" }
};

const H = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: H });
class E extends Error { constructor(m, s = 400) { super(m); this.status = s; } }
const now = () => Date.now();
const kwDay = (t = now()) => new Date(t + 3 * 3600e3).toISOString().slice(0, 10);   // Kuwait date
const plateKey = p => String(p || "").toUpperCase().replace(/[\s\-\/\.]/g, "");
const cleanPhone = p => {   // Kuwait-friendly: "5xxx xxxx", "965 5xxx xxxx", "00965…" and "+965…" all become +9655xxxxxxx
  let d = String(p || "").replace(/[^\d+]/g, ""); if (d.startsWith("00")) d = "+" + d.slice(2);
  const n = d.replace(/\D/g, ""); if (d.startsWith("+")) return "+" + n;
  if (n.length === 8) return "+965" + n; if (n.length === 11 && n.startsWith("965")) return "+" + n; return n;
};
const cleanId = s => String(s || "").toUpperCase().replace(/\s+/g, "").slice(0, 20);
const idOK = s => /^[A-Z0-9][A-Z0-9\-\/]{1,19}$/.test(s);
async function checkId(env, sid, role, selfId) {   // Staff ID: required for drivers, PUMC and garage; optional for management; never shared
  if (!sid) { if (role !== "admin") throw new E("Please enter your WIYAK Staff ID."); return null; }
  if (!idOK(sid)) throw new E("That Staff ID doesn't look right. Use only numbers and letters, e.g. 11340.");
  const x = await one(env, "SELECT id FROM users WHERE staff_id=? AND id<>?", sid, selfId || 0);
  if (x) throw new E("That Staff ID is already used by someone else. Please check it, or speak to management.");
  return sid;
}
const phoneVariants = p => { const c = cleanPhone(p), n = c.replace(/\D/g, ""); return [...new Set([c, n, n.length === 11 && n.startsWith("965") ? n.slice(3) : n])]; };
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const rand = n => hex(crypto.getRandomValues(new Uint8Array(n)));
async function body(req) { try { return await req.json(); } catch (e) { return {}; } }

let ready = null;
function setup(env) {
  return ready ||= env.DB.batch([
    `CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT UNIQUE, name TEXT, role TEXT, salt TEXT, pin TEXT, active INTEGER DEFAULT 1, fails INTEGER DEFAULT 0, lock_until INTEGER DEFAULT 0, created INTEGER)`,
    `CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, uid INTEGER, created INTEGER)`,
    `CREATE TABLE IF NOT EXISTS cars(id INTEGER PRIMARY KEY AUTOINCREMENT, pkey TEXT UNIQUE, plate TEXT, model TEXT, status TEXT DEFAULT 'fit', note TEXT, last_km INTEGER, updated INTEGER, created INTEGER)`,
    `CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY AUTOINCREMENT, car_id INTEGER, plate TEXT, uid INTEGER, name TEXT, cat TEXT, drivable INTEGER, text TEXT, lat REAL, lng REAL, photos INTEGER DEFAULT 0, open INTEGER DEFAULT 1, ack_by TEXT, ack_at INTEGER, created INTEGER, day TEXT)`,
    `CREATE TABLE IF NOT EXISTS inspections(id INTEGER PRIMARY KEY AUTOINCREMENT, car_id INTEGER, plate TEXT, uid INTEGER, name TEXT, shift TEXT, checks TEXT, note TEXT, photos INTEGER DEFAULT 0, video INTEGER DEFAULT 0, vdur INTEGER DEFAULT 0, created INTEGER, day TEXT, purged INTEGER DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS returns(id INTEGER PRIMARY KEY AUTOINCREMENT, car_id INTEGER, plate TEXT, uid INTEGER, name TEXT, shift TEXT, km INTEGER, prev_km INTEGER, note TEXT, photo INTEGER DEFAULT 0, created INTEGER, day TEXT)`,
    `CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, car_id INTEGER, plate TEXT, uid INTEGER, name TEXT, role TEXT, action TEXT, status TEXT, note TEXT, created INTEGER)`,
    `CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT)`,
    `CREATE INDEX IF NOT EXISTS ix_rep ON reports(open, created)`,
    `CREATE INDEX IF NOT EXISTS ix_ret ON returns(day)`,
    `CREATE INDEX IF NOT EXISTS ix_ins ON inspections(day)`,
    `CREATE INDEX IF NOT EXISTS ix_ev ON events(car_id, created)`,
    `CREATE TABLE IF NOT EXISTS notices(id INTEGER PRIMARY KEY AUTOINCREMENT, uid INTEGER, by_name TEXT, title TEXT, body TEXT, audience TEXT, important INTEGER DEFAULT 0, remind_min INTEGER DEFAULT 0, audio INTEGER DEFAULT 0, active INTEGER DEFAULT 1, created INTEGER, expires INTEGER)`,
    `CREATE TABLE IF NOT EXISTS notice_reads(notice_id INTEGER, uid INTEGER, ack_at INTEGER, PRIMARY KEY(notice_id, uid))`,
    `CREATE TABLE IF NOT EXISTS chat(id INTEGER PRIMARY KEY AUTOINCREMENT, uid INTEGER, name TEXT, role TEXT, text TEXT, photo INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, created INTEGER)`,
    `CREATE TABLE IF NOT EXISTS mroom(id INTEGER PRIMARY KEY AUTOINCREMENT, uid INTEGER, name TEXT, role TEXT, text TEXT, photo INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, created INTEGER)`,
    `CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, by_uid INTEGER, by_name TEXT, action TEXT, target TEXT, phone TEXT, role TEXT, detail TEXT, created INTEGER)`,
    `CREATE TABLE IF NOT EXISTS devices(id INTEGER PRIMARY KEY AUTOINCREMENT, uid INTEGER, hash TEXT, created INTEGER)`,
    `CREATE INDEX IF NOT EXISTS ix_dev ON devices(hash, uid)`,
    `CREATE TABLE IF NOT EXISTS dreq(id INTEGER PRIMARY KEY AUTOINCREMENT, khash TEXT UNIQUE, dhash TEXT, uid INTEGER, typed TEXT, kind TEXT, status TEXT DEFAULT 'pending', decided_by TEXT, created INTEGER)`,
    `CREATE TABLE IF NOT EXISTS push_subs(id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT UNIQUE, uid INTEGER, p256dh TEXT, auth TEXT, created INTEGER)`,
    `CREATE TABLE IF NOT EXISTS motiv(id INTEGER PRIMARY KEY AUTOINCREMENT, uid INTEGER, by_name TEXT, text TEXT, src TEXT, tr TEXT, deleted INTEGER DEFAULT 0, created INTEGER)`
  ].map(s => env.DB.prepare(s))).then(() => Promise.all(["ALTER TABLE inspections ADD COLUMN km INTEGER", "ALTER TABLE reports ADD COLUMN audio INTEGER DEFAULT 0", "ALTER TABLE events ADD COLUMN audio INTEGER DEFAULT 0", "ALTER TABLE users ADD COLUMN owner INTEGER DEFAULT 0", "ALTER TABLE users ADD COLUMN pending INTEGER DEFAULT 0", "ALTER TABLE users ADD COLUMN staff_id TEXT", "ALTER TABLE reports ADD COLUMN staff_id TEXT", "ALTER TABLE inspections ADD COLUMN staff_id TEXT", "ALTER TABLE returns ADD COLUMN staff_id TEXT", "ALTER TABLE reports ADD COLUMN reply TEXT"]
      .map(q => env.DB.prepare(q).run().catch(() => {}))))
    // the person who set the app up is the App admin (builder)
    .then(() => env.DB.prepare("UPDATE users SET owner=1 WHERE id=(SELECT MIN(id) FROM users) AND NOT EXISTS (SELECT 1 FROM users WHERE owner=1)").run().catch(() => {}))
    .catch(e => { ready = null; throw e; });
}
const one = (env, sql, ...a) => env.DB.prepare(sql).bind(...a).first();
const all = async (env, sql, ...a) => (await env.DB.prepare(sql).bind(...a).all()).results;
const run = (env, sql, ...a) => env.DB.prepare(sql).bind(...a).run();
async function getSetting(env, k, d) { const r = await one(env, "SELECT v FROM settings WHERE k=?", k); return r ? JSON.parse(r.v) : d; }

async function who(req, env, q) {
  const a = req.headers.get("Authorization") || (q.get("t") ? "Bearer " + q.get("t") : "");
  const tok = a.startsWith("Bearer ") ? a.slice(7) : "";
  if (!/^[a-f0-9]{40,80}$/.test(tok)) return null;
  const u = await one(env, "SELECT u.* FROM sessions s JOIN users u ON u.id=s.uid WHERE s.token=? AND u.active=1", tok);
  return u ? { ...u, token: tok } : null;
}
const need = (u, roles) => { if (!u) throw new E("Please sign in.", 401); if (roles && !roles.includes(u.role)) throw new E("Your account can't do that.", 403); return u; };
const pubUser = u => ({ id: u.id, name: u.name, phone: u.phone, role: u.role, active: !!u.active, owner: !!u.owner, pending: !!u.pending, created: u.created, staff_id: u.staff_id || "" });
async function carByPlate(env, plate) { const k = plateKey(plate); if (!k) throw new E("Please enter the plate number."); const c = await one(env, "SELECT * FROM cars WHERE pkey=?", k); if (!c) throw new E(`Car ${String(plate).toUpperCase()} isn't in the fleet list. Check the plate or ask management to add it.`, 404); return c; }
async function logEvent(env, car, u, action, status, note) {
  return (await run(env, "INSERT INTO events(car_id,plate,uid,name,role,action,status,note,created) VALUES(?,?,?,?,?,?,?,?,?)", car.id, car.plate, u ? u.id : null, u ? u.name : "System", u ? u.role : "", action, status, note || "", now())).meta.last_row_id;
}
async function setStatus(env, car, status, u, action, note) {
  await run(env, "UPDATE cars SET status=?, updated=? WHERE id=?", status, now(), car.id);
  return logEvent(env, car, u, action, status, note);
}

/* high-risk cars: many reports in 30 days or many garage visits in 90 days (low fuel doesn't count) */
const RISK = { high: { r30: 3, g90: 3 }, watch: { r30: 2, g90: 2 } };
async function riskMap(env) {
  const [reps, gar] = await Promise.all([
    all(env, "SELECT car_id, cat FROM reports WHERE created>? AND cat<>'fuel'", now() - 30 * 864e5),
    all(env, "SELECT car_id, COUNT(*) n FROM events WHERE status='sent_garage' AND created>? GROUP BY car_id", now() - 90 * 864e5)]);
  const m = {};
  for (const r of reps) { const x = m[r.car_id] ||= { r30: 0, g90: 0, cats: {} }; x.r30++; x.cats[r.cat] = (x.cats[r.cat] || 0) + 1; }
  for (const g of gar) (m[g.car_id] ||= { r30: 0, g90: 0, cats: {} }).g90 = g.n;
  for (const id in m) { const x = m[id]; x.level = x.r30 >= RISK.high.r30 || x.g90 >= RISK.high.g90 ? "high" : x.r30 >= RISK.watch.r30 || x.g90 >= RISK.watch.g90 ? "watch" : "";
    x.top = Object.entries(x.cats).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k, n]) => ({ cat: k, label: (CATS[k] || CATS.other).label, n })); delete x.cats; }
  return m;
}
async function feedKey(env, renew) {
  let k = renew ? null : await getSetting(env, "feed_key", null);
  if (!k) { k = rand(16); await run(env, "INSERT INTO settings(k,v) VALUES('feed_key',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", JSON.stringify(k)); }
  return k;
}
const csvOut = (head, rows, name) => new Response("\uFEFF" + [head.join(","), ...rows.map(r => r.map(v => `"${String(v ?? "").replace(/"/g, '""')}"`).join(","))].join("\n"),
  { headers: { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "no-store", ...(name ? { "Content-Disposition": `attachment; filename="${name}"` } : {}) } });
const kwTime = t => new Date(t + 3 * 3600e3).toISOString().slice(11, 16);

/* live spreadsheet links (secret key in the address, no sign-in): used by Google Sheets =IMPORTDATA() or Excel "From Web" */
async function feed(env, url, req) {
  await setup(env);
  const [, , key, file] = url.pathname.split("/");
  const k = await getSetting(env, "feed_key", null);
  if (!k || key !== k) return new Response("Not found", { status: 404 });
  if (file === "m") {   // photo/video links in the spreadsheet (same secret link, car checks and odometer photos only)
    const mk = url.pathname.split("/").slice(4).join("/");
    if (!/^(insp\/\d+\/(p[0-5]|v)|ret\/\d+\/p0)$/.test(mk)) return new Response("Not found", { status: 404 });
    return serveMedia(req, env, mk);
  }
  const base = `${url.origin}/feed/${k}/m/`;
  if (file === "km.csv") {
    const days = Math.max(1, Math.min(62, +url.searchParams.get("days") || 1)), from = kwDay(now() - (days - 1) * 864e5);
    const rows = await all(env, "SELECT * FROM returns WHERE day>=? ORDER BY day, created", from);
    return csvOut(["Date", "Time", "Plate", "Driver", "Staff ID", "Shift", "Km", "Previous km", "Distance", "Note", "Odometer photo"], rows.map(r => [r.day, kwTime(r.created), r.plate, r.name, r.staff_id, r.shift, r.km, r.prev_km, r.prev_km ? r.km - r.prev_km : "", r.note, r.photo ? base + `ret/${r.id}/p0` : ""]));
  }
  if (file === "checks.csv") {
    const days = Math.max(1, Math.min(62, +url.searchParams.get("days") || 1)), from = kwDay(now() - (days - 1) * 864e5);
    const rows = await all(env, "SELECT * FROM inspections WHERE day>=? ORDER BY day, created", from);
    return csvOut(["Date", "Time", "Plate", "Driver", "Staff ID", "Shift", "Morning km", "Car check", "Issues", "Note", "Video", "Photo 1", "Photo 2", "Photo 3", "Photo 4", "Photo 5", "Photo 6"], rows.map(r => {
      const ch = JSON.parse(r.checks || "{}"), bad = CHECK_LABELS.filter(([x]) => ch[x] === "issue").map(([, l]) => l), media = !r.purged;
      return [r.day, kwTime(r.created), r.plate, r.name, r.staff_id, r.shift, r.km, bad.length ? "⚠️ Completed – issues" : "✅ Completed – all OK", bad.join(", "), r.note,
        r.video ? (media ? base + `insp/${r.id}/v` : "removed after 30 days") : "", ...[0, 1, 2, 3, 4, 5].map(n => n < r.photos ? (media ? base + `insp/${r.id}/p${n}` : "removed") : "")]; }));
  }
  if (file === "fleet.csv") {
    const [cars, risk] = await Promise.all([all(env, "SELECT * FROM cars WHERE status<>'retired' ORDER BY plate"), riskMap(env)]);
    return csvOut(["Plate", "Model", "Status", "Safe to drive", "Last km", "Reports (30 days)", "Garage visits (90 days)", "Risk", "Last update"],
      cars.map(c => { const r = risk[c.id] || {}; return [c.plate, c.model, STATUS[c.status], c.status === "fit" ? "YES" : "NO", c.last_km, r.r30 || 0, r.g90 || 0, r.level === "high" ? "HIGH" : r.level === "watch" ? "Watch" : "", c.updated ? kwDay(c.updated) + " " + kwTime(c.updated) : ""]; }));
  }
  return new Response("Not found", { status: 404 });
}

async function serveMedia(req, env, key) {
  let obj;
  try { obj = await env.MEDIA.get(key, req.headers.has("range") ? { range: req.headers } : {}); } catch (e) { return new Response("Bad range", { status: 416 }); }
  if (!obj) return new Response("Not found", { status: 404 });
  const h = new Headers(); obj.writeHttpMetadata(h); h.set("ETag", obj.httpEtag); h.set("Accept-Ranges", "bytes"); h.set("Cache-Control", "private, max-age=3600");
  let status = 200;
  if (req.headers.has("range") && obj.range) {
    const size = obj.size; let off = obj.range.offset, len = obj.range.length;
    if (obj.range.suffix != null) { off = Math.max(0, size - obj.range.suffix); len = size - off; }
    off = off || 0; if (len == null) len = size - off;
    h.set("Content-Range", `bytes ${off}-${off + len - 1}/${size}`); h.set("Content-Length", String(len)); status = 206;
  } else h.set("Content-Length", String(obj.size));
  return new Response(obj.body, { status, headers: h });
}

async function api(req, env, url, ctx) {
  const q = url.searchParams, p = url.pathname.replace(/\/+$/, ""), POST = req.method === "POST";
  await setup(env);

  /* ---------- sign-in ---------- */
  if (p === "/api/setup" && !POST) return json({ needsSetup: !(await one(env, "SELECT id FROM users LIMIT 1")) });
  /* No PINs. People sign in with name + phone; the first time on a new phone, a manager approves it. That phone is then remembered. */
  if (p === "/api/setup" && POST) {
    if (await one(env, "SELECT id FROM users LIMIT 1")) throw new E("The app is already set up. Please sign in.", 403);
    const b = await body(req), phone = cleanPhone(b.phone), name = String(b.name || "").trim().slice(0, 60);
    if (!name || phone.replace(/\D/g, "").length < 8) throw new E("Enter your name and phone number.");
    if (!devOK(b.dev)) throw new E("Please refresh the page and try again.");
    const r = await run(env, "INSERT INTO users(phone,name,role,owner,created) VALUES(?,?,?,1,?)", phone, name, "admin", now());
    await trust(env, r.meta.last_row_id, b.dev);
    return json({ token: await newSession(env, r.meta.last_row_id) });
  }
  if (p === "/api/login" && POST) {
    const b = await body(req); if (!devOK(b.dev)) throw new E("Please refresh the page and try again.");
    const sid = cleanId(b.phone), pv = phoneVariants(b.phone);
    const x = (idOK(sid) && await one(env, "SELECT * FROM users WHERE staff_id=? ORDER BY active DESC LIMIT 1", sid)) || await one(env, `SELECT * FROM users WHERE phone IN (${pv.map(() => "?").join(",")}) ORDER BY active DESC LIMIT 1`, ...pv);
    const typed = String(b.name || "").trim().replace(/\s+/g, " ").slice(0, 60);
    if (typed.length < 2) throw new E("Please enter your name.");
    if (x && x.pending) return json({ waiting: true, signup: true, name: x.name, key: await askApproval(env, ctx, url.origin, x, typed, b.dev, true, true) });
    if (!x || !x.active) throw new E("That phone number or Staff ID isn't registered. Tap “New here? Create an account” to sign up.", 401);
    if (b.role && ROLES.includes(b.role) && b.role !== x.role) throw new E(`This number is registered as ${ROLE_LABEL[x.role]}. Go back and choose "${ROLE_LABEL[x.role]}".`, 403);
    if (await trusted(env, x.id, b.dev)) return json({ token: await newSession(env, x.id), user: pubUser(x) });
    if (b.rescue != null && x.owner) {   // App admin's emergency way in (Cloudflare variable RESCUE_CODE)
      if (x.lock_until > now()) throw new E(`Too many wrong codes. Try again in ${Math.ceil((x.lock_until - now()) / 60000)} minutes.`, 429);
      if (!env.RESCUE_CODE || String(b.rescue).trim() !== String(env.RESCUE_CODE).trim()) {
        const f = x.fails + 1; await run(env, "UPDATE users SET fails=?, lock_until=? WHERE id=?", f >= 5 ? 0 : f, f >= 5 ? now() + 30 * 60000 : 0, x.id);
        throw new E("That rescue code is wrong.", 401);
      }
      await run(env, "UPDATE users SET fails=0, lock_until=0 WHERE id=?", x.id); await trust(env, x.id, b.dev);
      return json({ token: await newSession(env, x.id), user: pubUser(x) });
    }
    return json({ waiting: true, name: x.name, rescue: !!(x.owner && env.RESCUE_CODE), key: await askApproval(env, ctx, url.origin, x, typed, b.dev, false) });
  }
  if (p === "/api/signup" && POST) {   // anyone can ask for an account; management approves it
    if (!(await one(env, "SELECT id FROM users LIMIT 1"))) throw new E("The app isn't set up yet.", 403);
    const b = await body(req), phone = cleanPhone(b.phone), name = String(b.name || "").trim().replace(/\s+/g, " ").slice(0, 60), role = ROLES.includes(b.role) ? b.role : "";
    if (!devOK(b.dev)) throw new E("Please refresh the page and try again.");
    if (name.length < 2) throw new E("Please enter your full name.");
    if (phone.replace(/\D/g, "").length < 8) throw new E("Please enter your phone number.");
    if (!role) throw new E("Please choose who you are: Driver, PUMC, Garage or Management.");
    const sid = await checkId(env, cleanId(b.staff_id), role);
    const pv = phoneVariants(b.phone), x = await one(env, `SELECT * FROM users WHERE phone IN (${pv.map(() => "?").join(",")}) LIMIT 1`, ...pv);
    if (x) throw new E(x.pending ? "Your request is already waiting for approval. Go back and sign in to wait for it." : x.active ? "This number already has an account. Go back and sign in." : "The account for this number was switched off. Please contact management.");
    if ((await one(env, "SELECT COUNT(*) n FROM users WHERE pending=1 AND created>?", now() - 3600e3)).n >= 30) throw new E("Too many sign-ups right now. Please try again in an hour.", 429);
    const r = await run(env, "INSERT INTO users(phone,name,role,staff_id,active,pending,created) VALUES(?,?,?,?,0,1,?)", phone, name, role, sid, now());
    const nu = await one(env, "SELECT * FROM users WHERE id=?", r.meta.last_row_id);
    return json({ waiting: true, signup: true, name, key: await askApproval(env, ctx, url.origin, nu, name, b.dev, true) });
  }
  if (p === "/api/device/check" && POST) {   // the waiting phone asks: approved yet?
    const b = await body(req), r = await one(env, "SELECT * FROM dreq WHERE khash=?", await sha(String(b.key || "")));
    if (!r || r.status === "used") return json({ gone: true });
    if (r.status === "rejected") return json({ rejected: true });
    if (r.status === "approved") {
      const x = await one(env, "SELECT * FROM users WHERE id=? AND active=1", r.uid); if (!x) return json({ rejected: true });
      await run(env, "UPDATE dreq SET status='used' WHERE id=?", r.id);
      if (!(await one(env, "SELECT id FROM devices WHERE uid=? AND hash=?", x.id, r.dhash))) await run(env, "INSERT INTO devices(uid,hash,created) VALUES(?,?,?)", x.id, r.dhash, now());
      return json({ token: await newSession(env, x.id), user: pubUser(x) });
    }
    if (now() - r.created > 864e5) return json({ expired: true });
    return json({ waiting: true });
  }
  const u = await who(req, env, q);
  if (p === "/api/me/staffid" && POST) {
    need(u); const b = await body(req), sid = await checkId(env, cleanId(b.staff_id), u.role, u.id);
    await run(env, "UPDATE users SET staff_id=? WHERE id=?", sid, u.id); return json({ ok: true, staff_id: sid || "" });
  }
  if (p === "/api/device/trust" && POST) { need(u); const b = await body(req); await trust(env, u.id, b.dev); return json({ ok: true }); }
  if (p === "/api/logout" && POST) { if (u) await run(env, "DELETE FROM sessions WHERE token=?", u.token); return json({ ok: true }); }
  if (p === "/api/me") {
    need(u);
    return json({ user: pubUser(u), shifts: await getSetting(env, "shifts", DEFAULT_SHIFTS), contacts: await getSetting(env, "contacts", DEFAULT_CONTACTS), help: await getSetting(env, "help_phone", DEFAULT_HELP), cats: CATS, statuses: STATUS, today: kwDay() });
  }

  /* ---------- media ---------- */
  if (p === "/api/media" && POST) {
    need(u);
    const kind = q.get("kind"), id = +q.get("id") || 0, n = Math.max(0, Math.min(6, +q.get("n") || 0));
    const table = { rep: "reports", insp: "inspections", ret: "returns", mroom: "mroom", ev: "events", nt: "notices" }[kind]; if (!table) throw new E("Unknown upload");
    const row = await one(env, `SELECT * FROM ${table} WHERE id=?`, id);
    if (!row || (row.uid !== u.id && u.role !== "admin")) throw new E("Not found", 404);
    const type = (req.headers.get("Content-Type") || "").split(";")[0].toLowerCase(), len = +req.headers.get("Content-Length") || 0;
    const isVideo = type.startsWith("video/"), isAudio = type.startsWith("audio/");
    if (!len) throw new E("Upload failed. Please try again.");
    if (isAudio || kind === "ev" || kind === "nt") {
      if (!isAudio || !["rep", "ev", "nt"].includes(kind)) throw new E("Voice notes can be added to reports and PUMC/garage updates.");
      if (len > AUDIO_MAX) throw new E("The voice note is too long (max 60 seconds).", 413);
      await env.MEDIA.put(`${kind}/${id}/a`, req.body, { httpMetadata: { contentType: type } });
      await run(env, `UPDATE ${table} SET audio=1 WHERE id=?`, id);
      return json({ ok: true });
    }
    if (isVideo) {
      if (kind !== "insp") throw new E("Videos can only be added to inspections.");
      const dur = Math.round(+q.get("dur") || 0);
      if (len > VIDEO_MAX) throw new E("The video is too big (max 30 MB).", 413);
      if (dur < 1 || dur > VIDEO_SEC + 1) throw new E(`Videos can be up to ${VIDEO_SEC} seconds.`);
      await env.MEDIA.put(`${kind}/${id}/v`, req.body, { httpMetadata: { contentType: type } });
      await run(env, "UPDATE inspections SET video=1, vdur=? WHERE id=?", dur, id);
    } else {
      if (!type.startsWith("image/") || len > PHOTO_MAX) throw new E("Please choose a photo (it was too big).");
      await env.MEDIA.put(`${kind}/${id}/p${n}`, req.body, { httpMetadata: { contentType: "image/jpeg" } });
      if (kind === "ret" || kind === "mroom") await run(env, `UPDATE ${table} SET photo=1 WHERE id=?`, id);
      else await run(env, `UPDATE ${table} SET photos=MAX(photos, ?) WHERE id=?`, n + 1, id);
    }
    return json({ ok: true });
  }
  if (p === "/api/media" && !POST) {
    need(u);
    const key = q.get("key") || "";
    if (!/^(rep|insp|ret|mroom|ev|nt)\/\d+\/(p[0-5]|v|a)$/.test(key)) return new Response("Not found", { status: 404 });
    if (key.startsWith("mroom/")) { if (u.role !== "admin") return new Response("Not found", { status: 404 }); }   // Management Room: management only
    else if (key.startsWith("nt/")) { /* announcements: everyone signed in */ }
    else if (key.startsWith("ev/")) { if (u.role === "driver") return new Response("Not found", { status: 404 }); }
    else if (u.role === "driver") {   // drivers may only see their own uploads
      const [kind, id] = key.split("/"), table = { rep: "reports", insp: "inspections", ret: "returns" }[kind];
      const row = await one(env, `SELECT uid FROM ${table} WHERE id=?`, +id); if (!row || row.uid !== u.id) return new Response("Not found", { status: 404 });
    }
    return serveMedia(req, env, key);
  }

  /* ---------- cars ---------- */
  if (p === "/api/car" && !POST) {
    need(u);
    const c = await carByPlate(env, q.get("plate"));
    const rep = await one(env, "SELECT id,cat,text,name,created,drivable FROM reports WHERE car_id=? AND open=1 ORDER BY id DESC LIMIT 1", c.id);
    const ev = await one(env, "SELECT action,name,created,note FROM events WHERE car_id=? ORDER BY id DESC LIMIT 1", c.id);
    if (u.role === "driver") return json({ car: { id: c.id, plate: c.plate, model: c.model, status: c.status }, statusLabel: STATUS[c.status], safe: c.status === "fit" });
    return json({ car: c, statusLabel: STATUS[c.status], safe: c.status === "fit", openReport: rep, lastEvent: ev });
  }
  if (p === "/api/plates") {
    need(u); const k = plateKey(q.get("q"));
    if (k.length < 2) return json({ cars: [] });
    return json({ cars: await all(env, "SELECT id,plate,model,status FROM cars WHERE pkey LIKE ? AND status<>'retired' ORDER BY plate LIMIT 8", "%" + k + "%") });
  }
  if (p === "/api/cars" && !POST) {
    need(u, ["pumc", "garage", "admin"]);
    const st = q.get("status"), ALLOW = { pumc: ["reported", "acknowledged", "pumc_hold", "sent_garage", "in_garage", "returned"], garage: ["sent_garage", "in_garage", "returned"] }[u.role];
    if (ALLOW && st && !ALLOW.includes(st)) throw new E("Your account can't see these cars.", 403);
    let rows = st ? await all(env, "SELECT * FROM cars WHERE status=? ORDER BY updated DESC", st)
      : await all(env, "SELECT * FROM cars WHERE status<>'retired' ORDER BY CASE status WHEN 'fit' THEN 1 ELSE 0 END, updated DESC");
    if (ALLOW) rows = rows.filter(c => ALLOW.includes(c.status));
    if (u.role === "admin") { const rm = await riskMap(env); rows = rows.map(c => rm[c.id] && rm[c.id].level ? { ...c, risk: rm[c.id] } : c); }
    if (rows.length) {
      const [reps, notes] = await Promise.all([all(env, "SELECT id,car_id,cat,text,drivable,photos,audio,name,created FROM reports WHERE open=1 ORDER BY id DESC LIMIT 500"),
        all(env, "SELECT id,car_id,name,role,action,note,audio,status,created FROM events WHERE created>? ORDER BY id DESC LIMIT 1500", now() - 30 * 864e5)]);
      // voice/text notes from PUMC & garage since the car was last marked fit (this repair only)
      const lastFit = {}; for (const e of notes) if (e.status === "fit" && !(e.car_id in lastFit)) lastFit[e.car_id] = e.id;
      rows = rows.map(c => ({ ...c, problems: reps.filter(r => r.car_id === c.id).slice(0, 3),
        notes: notes.filter(e => e.car_id === c.id && e.id > (lastFit[c.id] || 0) && ["pumc", "garage", "admin"].includes(e.role) && (e.audio || e.note)).slice(0, 4) }));
    }
    return json({ cars: rows });
  }
  if (p === "/api/cars" && POST) {   // add one or many: lines "PLATE, model"
    need(u, ["admin"]);
    const b = await body(req), lines = String(b.list || "").split(/\n+/).map(s => s.trim()).filter(Boolean).slice(0, 500);
    let added = 0, skipped = [];
    for (const line of lines) {
      const [plate, ...rest] = line.split(/[,\t;]/); const k = plateKey(plate);
      if (!k) continue;
      const r = await run(env, "INSERT OR IGNORE INTO cars(pkey,plate,model,status,updated,created) VALUES(?,?,?,?,?,?)", k, String(plate).trim().toUpperCase(), rest.join(" ").trim().slice(0, 60), "fit", now(), now());
      if (r.meta.changes) added++; else skipped.push(String(plate).trim().toUpperCase());
    }
    return json({ added, skipped });
  }
  if (p === "/api/car/edit" && POST) {
    need(u, ["admin"]);
    const b = await body(req), c = await one(env, "SELECT * FROM cars WHERE id=?", +b.id || 0); if (!c) throw new E("Car not found", 404);
    if (b.remove) { await setStatus(env, c, "retired", u, "Removed from fleet", b.note); return json({ ok: true }); }
    if (b.restore) { await setStatus(env, c, "fit", u, "Returned to fleet", b.note); return json({ ok: true }); }
    const k = plateKey(b.plate || c.plate);
    if (k !== c.pkey && await one(env, "SELECT id FROM cars WHERE pkey=?", k)) throw new E("Another car already has that plate.");
    await run(env, "UPDATE cars SET pkey=?, plate=?, model=?, updated=? WHERE id=?", k, String(b.plate || c.plate).trim().toUpperCase(), String(b.model ?? c.model ?? "").slice(0, 60), now(), c.id);
    return json({ ok: true });
  }
  if (p === "/api/carinfo") {
    need(u, ["admin"]);
    const c = await one(env, "SELECT * FROM cars WHERE id=?", +q.get("id") || 0); if (!c) throw new E("Car not found", 404);
    const staff = u.role !== "driver";
    const [events, reports, insp, rets] = await Promise.all([
      all(env, "SELECT * FROM events WHERE car_id=? ORDER BY id DESC LIMIT 40", c.id),
      all(env, "SELECT * FROM reports WHERE car_id=? ORDER BY id DESC LIMIT 20", c.id),
      staff ? all(env, "SELECT * FROM inspections WHERE car_id=? ORDER BY id DESC LIMIT 10", c.id) : [],
      staff ? all(env, "SELECT * FROM returns WHERE car_id=? ORDER BY id DESC LIMIT 15", c.id) : []]);
    return json({ car: c, statusLabel: STATUS[c.status], events, reports, inspections: insp, returns: rets, risk: (await riskMap(env))[c.id] || null });
  }

  /* ---------- driver submissions ---------- */
  if (p === "/api/report" && POST) {
    need(u);
    const b = await body(req), c = await carByPlate(env, b.plate), sc = !!b.startcheck;
    if (c.status === "retired") throw new E("This car has been removed from the fleet.");
    let cat = CATS[b.cat] ? b.cat : "other", text = String(b.text || "").trim().slice(0, 600), action;
    if (sc) {   // quick start-of-shift check: "Car fit? No" + reasons
      const rs = (Array.isArray(b.reasons) ? b.reasons : []).filter(k => START_REASONS[k]);
      if (!rs.length) throw new E("Please choose what's wrong.");
      if (rs.includes("other") && text.length < 3) throw new E("Please type what the other problem is.");
      cat = START_REASONS[rs[0]][0];
      text = (rs.filter(k => k !== "other").map(k => START_REASONS[k][1]).concat(rs.includes("other") ? [text] : []).join(", ")).slice(0, 600);
      action = "Not fit for duty: " + text.slice(0, 120);
    } else {
      if (cat === "other" && text.length < 3 && !b.voice) throw new E("Please describe the problem, or record a voice note.");
      action = `Reported: ${CATS[cat].label}`;
    }
    const r = await run(env, "INSERT INTO reports(car_id,plate,uid,name,staff_id,cat,drivable,text,lat,lng,created,day) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      c.id, c.plate, u.id, u.name, u.staff_id || null, cat, sc || b.drivable ? 1 : 0, text, +b.lat || null, +b.lng || null, now(), kwDay());
    const blocks = CATS[cat].block;
    if (blocks && c.status === "fit") await setStatus(env, c, "reported", u, action, sc ? "" : text);
    else await logEvent(env, c, u, action, c.status, sc ? "" : text);
    // tell the foreman (PUMC) on their phones
    const subs = await all(env, "SELECT ps.* FROM push_subs ps JOIN users us ON us.id=ps.uid WHERE us.role='pumc' AND us.active=1 LIMIT 40");
    if (subs.length && ctx) { const msg = { title: sc ? `🚫 ${c.plate} not fit for duty` : `New report: ${c.plate}`, body: `${u.name}${u.staff_id ? " (ID " + u.staff_id + ")" : ""}: ${sc ? text : CATS[cat].label + (text ? " – " + text : "")}${!sc && !b.drivable ? " · NOT safe to drive" : ""}`,
      tag: "wy-new-" + r.meta.last_row_id, important: sc || !b.drivable, url: "/#board" }, auth = {}; ctx.waitUntil(Promise.all(subs.map(sb => pushOne(env, sb, msg, url.origin, auth)))); }
    return json({ id: r.meta.last_row_id, blocked: blocks });
  }
  if (p === "/api/inspect" && POST) {
    need(u);
    const b = await body(req), c = await carByPlate(env, b.plate);
    if (c.status !== "fit") throw new E(`This car is "${STATUS[c.status]}". Do not drive it. Speak to PUMC.`, 409);
    const km = Math.round(+String(b.km || "").replace(/[^\d.]/g, ""));
    if (!km || km < 1 || km > 2_000_000) throw new E("Please enter the kilometres on the dashboard.");
    if (c.last_km && km < c.last_km && !b.confirmLower) return json({ needConfirm: true, lastKm: c.last_km }, 409);
    const shifts = await getSetting(env, "shifts", DEFAULT_SHIFTS);
    const checks = typeof b.checks === "object" && b.checks ? b.checks : {};
    const r = await run(env, "INSERT INTO inspections(car_id,plate,uid,name,staff_id,shift,checks,note,km,created,day) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      c.id, c.plate, u.id, u.name, u.staff_id || null, shifts.includes(b.shift) ? b.shift : String(b.shift || "").slice(0, 20), JSON.stringify(checks), String(b.note || "").slice(0, 600), km, now(), kwDay());
    await run(env, "UPDATE cars SET last_km=? WHERE id=?", km, c.id);
    return json({ id: r.meta.last_row_id, safe: true, statusLabel: STATUS[c.status] });
  }
  if (p === "/api/return" && POST) {
    need(u);
    const b = await body(req), c = await carByPlate(env, b.plate), km = Math.round(+String(b.km || "").replace(/[^\d.]/g, ""));
    if (!km || km < 1 || km > 2_000_000) throw new E("Please enter the kilometres on the dashboard.");
    if (c.last_km && km < c.last_km && !b.confirmLower) return json({ needConfirm: true, lastKm: c.last_km }, 409);
    const r = await run(env, "INSERT INTO returns(car_id,plate,uid,name,staff_id,shift,km,prev_km,note,created,day) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      c.id, c.plate, u.id, u.name, u.staff_id || null, String(b.shift || "").slice(0, 20), km, c.last_km || null, String(b.note || "").slice(0, 300), now(), kwDay());
    await run(env, "UPDATE cars SET last_km=? WHERE id=?", km, c.id);
    return json({ id: r.meta.last_row_id, prevKm: c.last_km || null });
  }
  if (p === "/api/mine") {
    need(u);
    const [reports, insp, rets] = await Promise.all([
      all(env, "SELECT r.*, c.status FROM reports r JOIN cars c ON c.id=r.car_id WHERE r.uid=? ORDER BY r.id DESC LIMIT 15", u.id),
      all(env, "SELECT * FROM inspections WHERE uid=? ORDER BY id DESC LIMIT 10", u.id),
      all(env, "SELECT * FROM returns WHERE uid=? ORDER BY id DESC LIMIT 10", u.id)]);
    return json({ reports, inspections: insp, returns: rets });
  }

  /* ---------- PUMC / garage / management ---------- */
  if (p === "/api/action" && POST) {
    need(u);
    const b = await body(req), A = ACTIONS[b.action]; if (!A) throw new E("Unknown action");
    if (!A.roles.includes(u.role)) throw new E("Your account can't do that.", 403);
    const c = await one(env, "SELECT * FROM cars WHERE id=?", +b.car || 0); if (!c) throw new E("Car not found", 404);
    if (!A.from.includes(c.status)) throw new E(`This car is "${STATUS[c.status]}", so that step isn't possible now. Refresh to see the latest.`, 409);
    const eventId = await setStatus(env, c, A.to, u, A.label, String(b.note || "").slice(0, 400));
    if (b.action === "ack" || b.action === "help") {   // PUMC's reply goes to the driver(s) who reported this car
      const reps = await all(env, "SELECT DISTINCT uid FROM reports WHERE car_id=? AND open=1", c.id);
      await run(env, "UPDATE reports SET ack_by=COALESCE(ack_by, ?), ack_at=COALESCE(ack_at, ?), reply=? WHERE car_id=? AND open=1", u.name, now(), b.action === "ack" ? "return" : "help", c.id);
      const help = await getSetting(env, "help_phone", DEFAULT_HELP), ids = reps.map(r => r.uid).filter(Boolean);
      if (ids.length && ctx) {
        const subs = await all(env, `SELECT * FROM push_subs WHERE uid IN (${ids.map(() => "?").join(",")}) LIMIT 40`, ...ids);
        const msg = b.action === "ack" ? { title: "PUMC: Acknowledged", body: `${c.plate}: please return the car to PUMC.`, tag: "wy-rep-" + c.id, url: "/#mine" }
          : { title: "PUMC: Hold – don't drive", body: `${c.plate}: do not drive. Call for help on ${help}.`, tag: "wy-rep-" + c.id, important: true, url: "/#mine" }, auth = {};
        if (subs.length) ctx.waitUntil(Promise.all(subs.map(sb => pushOne(env, sb, msg, url.origin, auth))));
      }
    }
    if (A.to === "fit") await run(env, "UPDATE reports SET open=0 WHERE car_id=? AND open=1", c.id);
    return json({ ok: true, status: A.to, eventId });
  }
  if (p === "/api/report/close" && POST) {   // for reports that don't take the car off the road (e.g. low fuel): "Noted"
    need(u, ["pumc", "admin"]);
    const b = await body(req), r = await one(env, "SELECT * FROM reports WHERE id=?", +b.id || 0); if (!r) throw new E("Report not found", 404);
    await run(env, "UPDATE reports SET open=0, ack_by=COALESCE(ack_by, ?), ack_at=COALESCE(ack_at, ?) WHERE id=?", u.name, now(), r.id);
    const c = await one(env, "SELECT * FROM cars WHERE id=?", r.car_id); if (c) await logEvent(env, c, u, "Report noted", c.status, String(b.note || ""));
    return json({ ok: true });
  }
  if (p === "/api/reports") {
    need(u, ["pumc", "admin"]);
    const open = q.get("open") !== "0";
    const rows = await all(env, `SELECT r.*, c.status, us.phone FROM reports r JOIN cars c ON c.id=r.car_id LEFT JOIN users us ON us.id=r.uid ${open ? "WHERE r.open=1" : "WHERE r.day=?"} ORDER BY r.id DESC LIMIT 100`, ...(open ? [] : [q.get("day") || kwDay()]));
    if (u.role !== "admin") rows.forEach(r => delete r.phone);
    return json({ reports: rows });
  }
  if (p === "/api/returns") {
    need(u, ["pumc", "admin"]);
    return json({ day: q.get("day") || kwDay(), returns: await all(env, "SELECT * FROM returns WHERE day=? ORDER BY id DESC", q.get("day") || kwDay()) });
  }
  if (p === "/api/inspections") {
    need(u, ["pumc", "admin"]);
    return json({ day: q.get("day") || kwDay(), inspections: await all(env, "SELECT * FROM inspections WHERE day=? ORDER BY id DESC", q.get("day") || kwDay()) });
  }
  if (p === "/api/dash") {
    need(u, ["admin"]);
    const d = kwDay();
    const [counts, rep, ins, ret, events] = await Promise.all([
      all(env, "SELECT status, COUNT(*) n FROM cars GROUP BY status"),
      one(env, "SELECT COUNT(*) n FROM reports WHERE day=?", d), one(env, "SELECT COUNT(*) n FROM inspections WHERE day=?", d),
      one(env, "SELECT COUNT(*) n, SUM(km - COALESCE(prev_km, km)) dist FROM returns WHERE day=?", d),
      all(env, "SELECT * FROM events ORDER BY id DESC LIMIT 150")]);
    const back = await one(env, "SELECT COUNT(DISTINCT e.car_id) n FROM events e JOIN cars c ON c.id=e.car_id WHERE e.action LIKE 'Repaired%' AND e.created>=? AND c.status='fit'", dayStart());
    const c = Object.fromEntries(counts.map(x => [x.status, x.n])), rm = await riskMap(env), ids = Object.keys(rm).filter(id => rm[id].level);
    const cars = ids.length ? await all(env, `SELECT id,plate,model,status FROM cars WHERE id IN (${ids.map(() => "?").join(",")}) AND status<>'retired'`, ...ids.map(Number)) : [];
    const risk = cars.map(x => ({ ...x, ...rm[x.id] })).sort((a, b) => (b.level === "high") - (a.level === "high") || b.r30 + b.g90 - a.r30 - a.g90);
    return json({ counts: c, total: counts.filter(x => x.status !== "retired").reduce((a, x) => a + x.n, 0),
      today: { reports: rep.n, inspections: ins.n, returns: ret.n, km: ret.dist || 0, backFit: back.n }, events, day: d, risk });
  }
  if (p === "/api/garage/history") {   // each garage visit: when the car was received, when it went back to PUMC, and what was wrong
    need(u, ["garage", "admin"]);
    const plateQ = plateKey(q.get("plate")), page = Math.max(0, +q.get("page") || 0);
    const evs = await all(env, `SELECT e.car_id, e.plate, e.action, e.name, e.note, e.created, c.model FROM events e LEFT JOIN cars c ON c.id=e.car_id
      WHERE e.action IN (?, ?) ${plateQ ? "AND c.pkey LIKE ?" : ""} ORDER BY e.car_id, e.id`, ACTIONS.receive.label, ACTIONS.repaired.label, ...(plateQ ? ["%" + plateQ + "%"] : []));
    const visits = [];
    for (const e of evs) {
      if (e.action === ACTIONS.receive.label) visits.push({ car_id: e.car_id, plate: e.plate, model: e.model || "", in_at: e.created, in_by: e.name, out_at: null, out_by: "", note: "" });
      else { const v = [...visits].reverse().find(x => x.car_id === e.car_id && !x.out_at); if (v) Object.assign(v, { out_at: e.created, out_by: e.name, note: e.note || "" }); }
    }
    visits.sort((a, b) => b.in_at - a.in_at);
    const pageRows = visits.slice(page * 30, page * 30 + 30);
    for (const v of pageRows) {   // the complaint that brought it in
      const r = await one(env, "SELECT cat, text FROM reports WHERE car_id=? AND created<=? ORDER BY id DESC LIMIT 1", v.car_id, v.in_at);
      v.problem = r ? [r.cat, r.text].filter(Boolean).join(": ") : "";
    }
    return json({ visits: pageRows, total: visits.length, more: visits.length > page * 30 + 30 });
  }
  if (p === "/api/history") {   // every reported car: who reported what, then each step with its date
    need(u, ["pumc", "admin"]);
    const before = +q.get("before") || 0, plateQ = plateKey(q.get("plate"));
    const reps = await all(env, `SELECT r.id, r.car_id, r.plate, r.name, r.staff_id, r.cat, r.text, r.drivable, r.reply, r.created, c.status FROM reports r JOIN cars c ON c.id=r.car_id
      WHERE 1=1 ${before ? "AND r.id<?" : ""} ${plateQ ? "AND c.pkey LIKE ?" : ""} ORDER BY r.id DESC LIMIT 40`, ...(before ? [before] : []), ...(plateQ ? ["%" + plateQ + "%"] : []));
    const ids = [...new Set(reps.map(r => r.car_id))];
    const evs = ids.length ? await all(env, `SELECT car_id, action, status, name, note, created FROM events WHERE car_id IN (${ids.map(() => "?").join(",")}) AND created>=? ORDER BY id`, ...ids, Math.min(...reps.map(r => r.created))) : [];
    const items = reps.map(r => {
      const steps = [];
      for (const e of evs) {
        if (e.car_id !== r.car_id || e.created < r.created || /^(Reported:|Not fit for duty:|Report noted)/.test(e.action)) continue;
        steps.push({ action: e.action, status: e.status, name: e.name, note: e.note, created: e.created });
        if (e.status === "fit") break;   // repair finished
      }
      return { ...r, label: (CATS[r.cat] || CATS.other).label, steps };
    });
    return json({ items, next: reps.length === 40 ? reps[reps.length - 1].id : null });
  }
  if (p === "/api/export") {
    need(u, ["pumc", "admin"]);
    const from = q.get("from") || kwDay(), to = q.get("to") || from;
    const rows = await all(env, "SELECT * FROM returns WHERE day>=? AND day<=? ORDER BY day, created", from, to);
    const esc = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const csv = ["Date,Time,Plate,Driver,Staff ID,Shift,Km,Previous km,Distance,Note",
      ...rows.map(r => [r.day, new Date(r.created + 3 * 3600e3).toISOString().slice(11, 16), r.plate, r.name, r.staff_id, r.shift, r.km, r.prev_km ?? "", r.prev_km ? r.km - r.prev_km : "", r.note].map(esc).join(","))].join("\n");
    return new Response("﻿" + csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="wiyak-km-${from}${to !== from ? "-to-" + to : ""}.csv"` } });
  }

  /* ---------- people & settings (management) ---------- */
  if (p === "/api/users" && !POST) { need(u, ["admin"]); return json({ users: (await all(env, "SELECT * FROM users ORDER BY active DESC, role, name")).map(pubUser) }); }
  if (p === "/api/users/pending") { need(u, ["admin"]);
    const [a, b] = await Promise.all([one(env, "SELECT COUNT(*) n FROM users WHERE pending=1"), one(env, "SELECT COUNT(*) n FROM dreq d JOIN users us ON us.id=d.uid WHERE d.status='pending' AND d.kind='phone' AND d.created>? AND us.active=1", now() - 864e5)]);
    return json({ n: a.n + b.n }); }
  if (p === "/api/requests") {   // new-phone sign-ins waiting for approval
    need(u, ["admin"]);
    return json({ phones: await all(env, "SELECT d.id, d.typed, d.created, us.id uid, us.name, us.phone, us.role FROM dreq d JOIN users us ON us.id=d.uid WHERE d.status='pending' AND d.kind='phone' AND d.created>? AND us.active=1 ORDER BY d.id DESC LIMIT 100", now() - 864e5) });
  }
  if (p === "/api/device/decide" && POST) {
    need(u, ["admin"]);
    const b = await body(req), r = await one(env, "SELECT * FROM dreq WHERE id=? AND status='pending'", +b.id || 0); if (!r) throw new E("This request was already handled.", 404);
    await run(env, "UPDATE dreq SET status=?, decided_by=? WHERE id=?", b.ok ? "approved" : "rejected", u.name, r.id);
    return json({ ok: true });
  }
  if (p === "/api/users/approve" && POST) {
    need(u, ["admin"]);
    const b = await body(req), x = await one(env, "SELECT * FROM users WHERE id=? AND pending=1", +b.id || 0); if (!x) throw new E("This request was already handled.", 404);
    if (b.reject) { await run(env, "UPDATE dreq SET status='rejected', decided_by=? WHERE uid=? AND status='pending'", u.name, x.id); await run(env, "DELETE FROM users WHERE id=?", x.id); return json({ ok: true }); }
    const role = ROLES.includes(b.role) ? b.role : x.role;
    await run(env, "UPDATE users SET active=1, pending=0, role=? WHERE id=?", role, x.id);
    await run(env, "UPDATE dreq SET status='approved', decided_by=? WHERE uid=? AND status='pending'", u.name, x.id);   // their phone gets in by itself
    return json({ ok: true, user: pubUser({ ...x, role, active: 1, pending: 0 }) });
  }
  if (p === "/api/reset" && POST) {   // App admin only: clear test data before going live (people and settings stay)
    need(u, ["admin"]); if (!u.owner) throw new E("Only the App admin can do this.", 403);
    const b = await body(req); if (String(b.confirm || "").trim().toUpperCase() !== "CLEAR") throw new E("Type CLEAR to confirm.");
    const prefixes = ["rep/", "insp/", "ret/", "ev/"].concat(b.chats ? ["nt/", "mroom/"] : []);
    let files = 0;
    for (const prefix of prefixes) {
      let cursor;
      do { const L = await env.MEDIA.list({ prefix, cursor, limit: 1000 }); const keys = L.objects.map(o => o.key);
        if (keys.length) { await env.MEDIA.delete(keys); files += keys.length; } cursor = L.truncated ? L.cursor : null; } while (cursor);
    }
    for (const t of ["reports", "inspections", "returns", "events"]) await run(env, `DELETE FROM ${t}`);
    if (b.chats) for (const t of ["notice_reads", "notices", "mroom", "motiv"]) await run(env, `DELETE FROM ${t}`);
    if (b.cars) await run(env, "DELETE FROM cars"); else await run(env, "UPDATE cars SET status='fit', last_km=NULL, updated=? WHERE status<>'retired'", now());
    if (b.audit) await run(env, "DELETE FROM audit");   // one-time clean start before going live; the line below still records that it happened
    await run(env, "INSERT INTO audit(by_uid,by_name,action,target,phone,role,detail,created) VALUES(?,?,?,?,?,?,?,?)", u.id, u.name, b.audit ? "Started fresh" : "Cleared all test data", "Whole app", "", "",
      `Reports, car checks, km and history${b.chats ? ", updates and chats" : ""}${b.cars ? ", all cars" : ""} · ${files} photo/video/voice files`, now());
    return json({ ok: true, files });
  }
  if (p === "/api/audit") { need(u, ["admin"]); if (!u.owner) throw new E("Only the App admin can see this.", 403); return json({ items: await all(env, "SELECT * FROM audit ORDER BY id DESC LIMIT 200") }); }
  if (p === "/api/users/delete" && POST) {   // remove a person; wipe=1 also removes everything they submitted (for test accounts)
    need(u, ["admin"]);
    const b = await body(req), x = await one(env, "SELECT * FROM users WHERE id=?", +b.id || 0); if (!x) throw new E("Person not found", 404);
    if (x.id === u.id) throw new E("You can't delete your own account.");
    if (x.owner) throw new E("The App admin account can't be deleted.", 403);
    if (b.wipe && !u.owner) throw new E("Only the App admin can delete everything a person submitted.", 403);
    if (b.wipe && now() - (x.created || 0) > WIPE_DAYS * 864e5) throw new E(`“Delete everything” only works on accounts less than ${WIPE_DAYS} days old (test accounts). Use “Delete account only” so their history stays.`, 403);
    let wiped = 0;
    if (b.wipe) wiped = await wipeUser(env, x.id);
    await run(env, "INSERT INTO audit(by_uid,by_name,action,target,phone,role,detail,created) VALUES(?,?,?,?,?,?,?,?)", u.id, u.name, b.wipe ? "Deleted account and everything submitted" : "Deleted account only (history kept)",
      x.name, x.phone, x.role, b.wipe ? `${wiped} record${wiped === 1 ? "" : "s"} removed` : "", now());   // permanent record: there is no way to delete these
    for (const t of ["sessions", "devices", "dreq", "push_subs", "notice_reads"]) await run(env, `DELETE FROM ${t} WHERE uid=?`, x.id);
    await run(env, "DELETE FROM users WHERE id=?", x.id);
    return json({ ok: true, wiped });
  }
  if (p === "/api/users" && POST) {
    need(u, ["admin"]);
    const b = await body(req), phone = cleanPhone(b.phone), role = ROLES.includes(b.role) ? b.role : "driver", name = String(b.name || "").trim().slice(0, 60);
    if (b.id) {
      const x = await one(env, "SELECT * FROM users WHERE id=?", +b.id); if (!x) throw new E("Person not found", 404);
      if (x.pending) throw new E("Approve or reject this sign-up first.");
      if (x.id === u.id && (role !== "admin" || b.active === false)) throw new E("You can't remove your own management access.");
      if (x.owner && !u.owner && (role !== "admin" || b.active === false || b.signout || (phone && phone !== x.phone))) throw new E("This is the App admin account. Only the App admin can change it.", 403);
      if (phone && phone !== x.phone && await one(env, "SELECT id FROM users WHERE phone=?", phone)) throw new E("Another person already has that phone number.");
      const sid = b.staff_id === undefined ? x.staff_id : await checkId(env, cleanId(b.staff_id), role, x.id);
      await run(env, "UPDATE users SET name=?, phone=?, role=?, staff_id=?, active=? WHERE id=?", name || x.name, phone || x.phone, role, sid, b.active === false ? 0 : 1, x.id);
      if (b.active === false || b.signout) { await run(env, "DELETE FROM sessions WHERE uid=?", x.id); await run(env, "DELETE FROM devices WHERE uid=?", x.id); }
      return json({ ok: true });
    }
    if (!name || phone.length < 7) throw new E("Enter the person's name and phone number.");
    if (await one(env, "SELECT id FROM users WHERE phone=?", phone)) throw new E("That phone number is already registered.");
    const sid = await checkId(env, cleanId(b.staff_id), role);
    await run(env, "INSERT INTO users(phone,name,role,staff_id,created) VALUES(?,?,?,?,?)", phone, name, role, sid, now());
    return json({ ok: true });
  }
  if (p === "/api/settings" && POST) {   // shifts and the help number belong to PUMC; contacts stay with Management
    need(u, ["admin", "pumc"]);
    const b = await body(req), out = { ok: true };
    if (u.role === "pumc" && b.contacts != null) throw new E("Only Management can change the contact list.", 403);
    if (u.role === "admin" && (b.shifts || b.help_phone != null)) throw new E("Shifts and the help number are set by PUMC.", 403);
    const save = (k, v) => run(env, "INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, JSON.stringify(v));
    if (b.shifts) {
      const shifts = (Array.isArray(b.shifts) ? b.shifts : []).map(s => String(s).trim().slice(0, 20)).filter(Boolean).slice(0, 10);
      if (!shifts.length) throw new E("Add at least one shift.");
      await save("shifts", shifts); out.shifts = shifts;
    }
    if (b.help_phone != null) {
      const h = String(b.help_phone).replace(/[^\d+]/g, "").slice(0, 16); if (h.replace(/\D/g, "").length < 3) throw new E("Enter the help number.");
      await save("help_phone", h); out.help = h;
    }
    if (b.contacts != null) {   // lines: "Name, number"
      const contacts = String(b.contacts).split(/\n+/).map(l => { const m = l.trim().match(/^(.*?)[,:\-–]?\s*(\+?[\d\s()]{7,})$/); return m ? { name: m[1].replace(/[,:\-–]\s*$/, "").trim().slice(0, 40) || "Contact", phone: cleanPhone(m[2]) } : null; }).filter(Boolean).slice(0, 12);
      await save("contacts", contacts); out.contacts = contacts;
    }
    return json(out);
  }

  if (p === "/api/feed") { need(u, ["admin"]); return json({ key: await feedKey(env, POST && (await body(req)).renew) }); }

  /* ---------- Announcements (management → everyone) ---------- */
  if (p === "/api/notices" && POST) {
    need(u, ["admin"]);
    const b = await body(req), title = String(b.title || "").trim().slice(0, 80), text = String(b.body || "").trim().slice(0, 1500);
    const aud = ["all", "driver", "pumc", "garage"].includes(b.audience) ? b.audience : "all";
    if (!title && !text && !b.voice) throw new E("Write a message or record a voice note.");
    const days = Math.max(1, Math.min(60, +b.days || 3)), remind = b.important ? Math.max(30, Math.min(1440, +b.remind || 120)) : 0;
    const r = await run(env, "INSERT INTO notices(uid,by_name,title,body,audience,important,remind_min,created,expires) VALUES(?,?,?,?,?,?,?,?,?)",
      u.id, u.name, title || "Update from management", text, aud, b.important ? 1 : 0, remind, now(), now() + days * 864e5);
    return json({ id: r.meta.last_row_id });
  }
  if (p === "/api/notices" && !POST) {   // my active announcements
    need(u);
    const rows = await all(env, `SELECT n.*, r.ack_at FROM notices n LEFT JOIN notice_reads r ON r.notice_id=n.id AND r.uid=? WHERE n.active=1 AND n.expires>? AND (n.audience='all' OR n.audience=?) ORDER BY n.id DESC LIMIT 30`, u.id, now(), u.role);
    return json({ notices: u.role === "admin" ? [] : rows });
  }
  if (p === "/api/notices/ack" && POST) {
    need(u); const b = await body(req);
    await run(env, "INSERT INTO notice_reads(notice_id,uid,ack_at) VALUES(?,?,?) ON CONFLICT(notice_id,uid) DO UPDATE SET ack_at=excluded.ack_at", +b.id || 0, u.id, now());
    return json({ ok: true });
  }
  if (p === "/api/notices/sent") {
    need(u, ["admin"]);
    const [rows, users, reads] = await Promise.all([all(env, "SELECT * FROM notices ORDER BY id DESC LIMIT 40"), all(env, "SELECT id,role FROM users WHERE active=1"),
      all(env, "SELECT notice_id, COUNT(*) n FROM notice_reads GROUP BY notice_id")]);
    const rc = Object.fromEntries(reads.map(x => [x.notice_id, x.n]));
    return json({ notices: rows.map(n => ({ ...n, recipients: users.filter(x => x.role !== "admin" && (n.audience === "all" || n.audience === x.role)).length, read: rc[n.id] || 0, live: !!n.active && n.expires > now() })) });
  }
  if (p === "/api/notices/who") {
    need(u, ["admin"]);
    const n = await one(env, "SELECT * FROM notices WHERE id=?", +q.get("id") || 0); if (!n) throw new E("Not found", 404);
    const people = await all(env, `SELECT us.id, us.name, us.phone, us.role, r.ack_at, EXISTS(SELECT 1 FROM push_subs ps WHERE ps.uid=us.id) push FROM users us LEFT JOIN notice_reads r ON r.uid=us.id AND r.notice_id=? WHERE us.active=1 AND us.role<>'admin' ${n.audience === "all" ? "" : "AND us.role=?"} ORDER BY r.ack_at IS NULL DESC, us.name`, n.id, ...(n.audience === "all" ? [] : [n.audience]));
    return json({ notice: n, people });
  }
  if (p === "/api/notices/delete" && POST) {   // the sender or the App admin; recorded in the Deletion record
    need(u, ["admin"]);
    const b = await body(req), n = await one(env, "SELECT * FROM notices WHERE id=?", +b.id || 0); if (!n) throw new E("This update was already deleted.", 404);
    if (n.uid !== u.id && !u.owner) throw new E(`Only ${n.by_name} (who sent it) or the App admin can delete this update.`, 403);
    if (n.audio) await env.MEDIA.delete(`nt/${n.id}/a`);
    await run(env, "DELETE FROM notice_reads WHERE notice_id=?", n.id); await run(env, "DELETE FROM notices WHERE id=?", n.id);
    await run(env, "INSERT INTO audit(by_uid,by_name,action,target,phone,role,detail,created) VALUES(?,?,?,?,?,?,?,?)", u.id, u.name, "Deleted an update", n.title, "", "",
      `Sent by ${n.by_name} to ${n.audience === "all" ? "everyone" : ROLE_LABEL[n.audience] + "s"} on ${kwDay(n.created)}${n.body ? ": “" + n.body.slice(0, 120) + (n.body.length > 120 ? "…" : "") + "”" : ""}`, now());
    return json({ ok: true });
  }
  if (p === "/api/notices/end" && POST) { need(u, ["admin"]); const b = await body(req); await run(env, "UPDATE notices SET active=0 WHERE id=?", +b.id || 0); return json({ ok: true }); }

  /* ---------- Push notifications: phones get Updates even when the app is closed ---------- */
  if (p === "/api/push/key") { need(u); return json({ key: (await vapid(env)).pub }); }
  if (p === "/api/push/sub" && POST) {
    need(u);
    const b = await body(req), ep = String(b.endpoint || ""), k = b.keys || {};
    let host = ""; try { const x = new URL(ep); if (x.protocol === "https:") host = x.hostname; } catch (e) {}
    if (!PUSH_HOSTS.some(h => host === h || host.endsWith("." + h)) || !/^[\w-]{80,100}$/.test(k.p256dh || "") || !/^[\w-]{16,30}$/.test(k.auth || "")) throw new E("This phone's notifications aren't supported.");
    await run(env, "INSERT INTO push_subs(endpoint,uid,p256dh,auth,created) VALUES(?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET uid=excluded.uid, p256dh=excluded.p256dh, auth=excluded.auth", ep, u.id, k.p256dh, k.auth, now());
    return json({ ok: true });
  }
  if (p === "/api/push/unsub" && POST) { need(u); const b = await body(req); await run(env, "DELETE FROM push_subs WHERE endpoint=? AND uid=?", String(b.endpoint || ""), u.id); return json({ ok: true }); }
  if (p === "/api/push/send" && POST) {   // sends to 40 phones per call; the sender's app keeps calling until next is null
    need(u, ["admin"]);
    const b = await body(req), n = await one(env, "SELECT * FROM notices WHERE id=?", +b.id || 0); if (!n) throw new E("Not found", 404);
    if (!n.active || n.expires < now()) throw new E("This update has ended.");
    const rem = !!b.remind, after = +b.after || 0;
    const subs = await all(env, `SELECT ps.* FROM push_subs ps JOIN users us ON us.id=ps.uid WHERE ps.id>? AND us.active=1 AND us.role<>'admin' AND (?='all' OR us.role=?)${rem ? " AND NOT EXISTS (SELECT 1 FROM notice_reads r WHERE r.notice_id=? AND r.uid=us.id)" : ""} ORDER BY ps.id LIMIT ${PUSH_BATCH}`,
      after, n.audience, n.audience, ...(rem ? [n.id] : []));
    const text = n.body ? n.title + ": " + n.body.slice(0, 140) + (n.body.length > 140 ? "…" : "") : n.title + (n.audio ? " (voice message)" : "");
    const msg = { title: rem ? "Reminder: please read this update" : n.important ? "⚠️ Important update from management" : "Update from WIYAK management", body: text, tag: "wy-nt-" + n.id, important: !!n.important, url: "/" };
    const auth = {}, ok = await Promise.all(subs.map(s => pushOne(env, s, msg, url.origin, auth)));
    return json({ sent: ok.filter(Boolean).length, next: subs.length === PUSH_BATCH ? subs[subs.length - 1].id : null });
  }

  /* ---------- Drivers Corner (drivers only) ---------- */
  /* ---------- Management Room: chat for management only ---------- */
  if (p === "/api/room" && !POST) {
    need(u, ["admin"]);
    const after = +q.get("after") || 0, before = +q.get("before") || 0;
    const rows = after ? await all(env, "SELECT id,uid,name,role,text,photo,deleted,created FROM mroom WHERE id>? ORDER BY id LIMIT 100", after)
      : (await all(env, `SELECT id,uid,name,role,text,photo,deleted,created FROM mroom ${before ? "WHERE id<?" : ""} ORDER BY id DESC LIMIT 100`, ...(before ? [before] : []))).reverse();
    const gone = after ? (await all(env, "SELECT id FROM mroom WHERE deleted=1 AND id>? AND id<=?", Math.max(0, after - 200), after)).map(r => r.id) : [];
    return json({ messages: rows.map(m => m.deleted ? { id: m.id, deleted: 1 } : m), gone, left: null });
  }
  if (p === "/api/room" && POST) {
    need(u, ["admin"]);
    const b = await body(req), text = String(b.text || "").trim().slice(0, ROOM_MAX);
    if (!text && !b.photo) throw new E("Type a message.");
    if ((text.match(/\S+/g) || []).length > ROOM_WORDS) throw new E(`Please keep messages to ${ROOM_WORDS} words.`);
    const last = await one(env, "SELECT created FROM mroom WHERE uid=? ORDER BY id DESC LIMIT 1", u.id);
    if (last && now() - last.created < 1000) throw new E("Slow down a little 🙂", 429);
    const r = await run(env, "INSERT INTO mroom(uid,name,role,text,created) VALUES(?,?,?,?,?)", u.id, u.name, u.role, text, now());
    return json({ id: r.meta.last_row_id, left: null });
  }
  if (p === "/api/room/delete" && POST) {
    need(u, ["admin"]);
    const b = await body(req), m = await one(env, "SELECT * FROM mroom WHERE id=?", +b.id || 0);
    if (!m || (m.uid !== u.id && !u.owner)) throw new E("Not found", 404);
    await run(env, "UPDATE mroom SET deleted=1, text='' WHERE id=?", m.id);
    if (m.photo) await env.MEDIA.delete(`mroom/${m.id}/p0`);
    return json({ ok: true });
  }

  /* ---------- Driver's Corner: daily motivation from management, translated ---------- */
  if (p === "/api/corner" && !POST) {
    need(u);
    const before = +q.get("before") || 0;
    const rows = await all(env, `SELECT id,by_name,text,src,tr,created FROM motiv WHERE deleted=0 ${before ? "AND id<?" : ""} ORDER BY id DESC LIMIT 20`, ...(before ? [before] : []));
    return json({ items: rows.map(r => ({ ...r, tr: JSON.parse(r.tr || "{}") })), langs: LANGS, canPost: u.role === "admin", ai: !!env.AI });
  }
  if (p === "/api/corner" && POST) {
    need(u, ["admin"]);
    const b = await body(req), text = String(b.text || "").trim().slice(0, MOTIV_MAX), src = LANGS[b.src] ? b.src : "en";
    if (text.length < 3) throw new E("Write the motivation first.");
    const tr = await translateAll(env, text, src);
    const r = await run(env, "INSERT INTO motiv(uid,by_name,text,src,tr,created) VALUES(?,?,?,?,?,?)", u.id, u.name, text, src, JSON.stringify(tr), now());
    return json({ id: r.meta.last_row_id, tr });
  }
  if (p === "/api/corner/edit" && POST) {   // fix one translation by hand, or translate again
    need(u, ["admin"]);
    const b = await body(req), m = await one(env, "SELECT * FROM motiv WHERE id=?", +b.id || 0); if (!m) throw new E("Not found", 404);
    const tr = JSON.parse(m.tr || "{}");
    if (b.retranslate) Object.assign(tr, await translateAll(env, m.text, m.src));
    else if (LANGS[b.lang] && b.lang !== m.src) { const t = String(b.text || "").trim().slice(0, MOTIV_MAX * 2); if (t) tr[b.lang] = t; else delete tr[b.lang]; }
    else if (b.lang === m.src) { const t = String(b.text || "").trim().slice(0, MOTIV_MAX); if (t.length < 3) throw new E("Write the motivation first."); await run(env, "UPDATE motiv SET text=? WHERE id=?", t, m.id); }
    await run(env, "UPDATE motiv SET tr=? WHERE id=?", JSON.stringify(tr), m.id);
    return json({ ok: true, tr });
  }
  if (p === "/api/corner/delete" && POST) {
    need(u, ["admin"]);
    const b = await body(req); await run(env, "UPDATE motiv SET deleted=1 WHERE id=?", +b.id || 0);
    return json({ ok: true });
  }
  throw new E("Not found", 404);
}

/* translate a motivation into every Driver's Corner language (keeps going if one language fails) */
async function translateAll(env, text, src) {
  const out = {};
  if (!env.AI) return out;
  await Promise.all(Object.keys(LANGS).filter(l => l !== src).map(async l => {
    try {
      // translate paragraph by paragraph so line breaks survive
      const parts = text.split(/\n+/), done = [];
      for (const part of parts) {
        if (!part.trim()) continue;
        const r = await env.AI.run("@cf/meta/m2m100-1.2b", { text: part, source_lang: src, target_lang: l });
        done.push((r && (r.translated_text || r.result && r.result.translated_text) || "").trim());
      }
      if (done.length && done.every(Boolean)) out[l] = done.join("\n\n");
    } catch (e) {}
  }));
  return out;
}

/* delete everything one person submitted, with its photos/videos/voice notes, then put affected cars back the way they were */
async function wipeUser(env, uid) {
  const [reps, insp, rets, evs, nts, room] = await Promise.all(["reports", "inspections", "returns", "events", "notices", "mroom"].map(t => all(env, `SELECT * FROM ${t} WHERE uid=?`, uid)));
  const keys = [
    ...reps.flatMap(r => [`rep/${r.id}/p0`, `rep/${r.id}/p1`, `rep/${r.id}/p2`, `rep/${r.id}/a`]),
    ...insp.flatMap(r => [0, 1, 2, 3, 4, 5].map(n => `insp/${r.id}/p${n}`).concat(`insp/${r.id}/v`)),
    ...rets.map(r => `ret/${r.id}/p0`), ...evs.map(r => `ev/${r.id}/a`), ...nts.map(r => `nt/${r.id}/a`), ...room.map(r => `mroom/${r.id}/p0`)];
  for (let i = 0; i < keys.length; i += 1000) await env.MEDIA.delete(keys.slice(i, i + 1000));
  const cars = [...new Set([...reps, ...insp, ...rets, ...evs].map(r => r.car_id).filter(Boolean))];
  await run(env, "DELETE FROM notice_reads WHERE notice_id IN (SELECT id FROM notices WHERE uid=?)", uid);
  for (const t of ["reports", "inspections", "returns", "events", "notices", "mroom", "motiv"]) await run(env, `DELETE FROM ${t} WHERE uid=?`, uid);
  for (const id of cars) {
    const last = await one(env, "SELECT status FROM events WHERE car_id=? ORDER BY id DESC LIMIT 1", id);
    const open = await one(env, "SELECT id FROM reports WHERE car_id=? AND open=1 LIMIT 1", id);
    let st = last ? last.status : "fit"; if (!open && ["reported", "acknowledged"].includes(st)) st = "fit";   // no report left to act on
    const km = await one(env, "SELECT MAX(km) km FROM (SELECT km FROM returns WHERE car_id=? UNION ALL SELECT km FROM inspections WHERE car_id=? AND km IS NOT NULL)", id, id);
    await run(env, "UPDATE cars SET status=?, last_km=? WHERE id=?", st, km ? km.km : null, id);
  }
  return reps.length + insp.length + rets.length + evs.length + nts.length + room.length;
}

/* ---------- phone approval ---------- */
const sha = async s => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s))));
const devOK = d => /^[a-f0-9]{32,64}$/.test(String(d || ""));
async function newSession(env, uid) { const token = rand(24); await run(env, "INSERT INTO sessions(token,uid,created) VALUES(?,?,?)", token, uid, now()); return token; }
async function trusted(env, uid, dev) { return devOK(dev) && !!(await one(env, "SELECT id FROM devices WHERE uid=? AND hash=?", uid, await sha(dev))); }
async function trust(env, uid, dev) { if (devOK(dev) && !(await trusted(env, uid, dev))) await run(env, "INSERT INTO devices(uid,hash,created) VALUES(?,?,?)", uid, await sha(dev), now()); }
async function askApproval(env, ctx, origin, x, typed, dev, signup, quiet) {
  if ((await one(env, "SELECT COUNT(*) n FROM dreq WHERE uid=? AND status='pending' AND created>?", x.id, now() - 864e5)).n >= 4) throw new E("This number already has requests waiting. Please ask a manager to approve.", 429);
  if ((await one(env, "SELECT COUNT(*) n FROM dreq WHERE created>?", now() - 3600e3)).n >= 80) throw new E("Too many requests right now. Please try again later.", 429);
  const key = rand(20);
  await run(env, "INSERT INTO dreq(khash,dhash,uid,typed,kind,status,created) VALUES(?,?,?,?,?,'pending',?)", await sha(key), await sha(dev), x.id, typed, signup ? "signup" : "phone", now());
  if (!quiet) {
    const subs = await all(env, "SELECT ps.* FROM push_subs ps JOIN users us ON us.id=ps.uid WHERE us.role='admin' AND us.active=1 LIMIT 40");
    const msg = { title: signup ? "New sign-up request" : "Sign-in on a new phone", body: signup ? `${x.name} wants to join as ${ROLE_LABEL[x.role]}. Tap to approve.` : `${x.name} (${ROLE_LABEL[x.role]}) is signing in on a new phone. Tap to approve.`, tag: "wy-approve", url: "/#people" }, auth = {};
    if (subs.length && ctx) ctx.waitUntil(Promise.all(subs.map(sb => pushOne(env, sb, msg, origin, auth))));
  }
  return key;
}

/* ---------- Web Push (VAPID + aes128gcm, done here with no outside service) ---------- */
const PUSH_BATCH = 40;   // phones per request (the free plan allows 50 outside calls per request)
const PUSH_HOSTS = ["fcm.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com"];
const te = s => new TextEncoder().encode(s);
const b64u = b => { let s = ""; for (const c of new Uint8Array(b)) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64u = s => { s = String(s).replace(/-/g, "+").replace(/_/g, "/"); s += "===".slice((s.length + 3) % 4); return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const rawPub = j => cat([4], unb64u(j.x), unb64u(j.y));
async function vapid(env) {   // the app's own push key, made once and kept in settings
  let v = await getSetting(env, "vapid", null);
  if (!v) {
    const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]), jwk = await crypto.subtle.exportKey("jwk", k.privateKey);
    await run(env, "INSERT OR IGNORE INTO settings(k,v) VALUES('vapid',?)", JSON.stringify({ jwk, pub: b64u(rawPub(jwk)) }));
    v = await getSetting(env, "vapid", null);
  }
  return v;
}
async function vapidHeader(env, endpoint, origin) {
  const v = await vapid(env), key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: v.jwk.x, y: v.jwk.y, d: v.jwk.d }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = o => b64u(te(JSON.stringify(o))), unsigned = part({ typ: "JWT", alg: "ES256" }) + "." + part({ aud: new URL(endpoint).origin, exp: Math.floor(now() / 1000) + 12 * 3600, sub: origin });
  return `vapid t=${unsigned}.${b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te(unsigned)))}, k=${v.pub}`;
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
async function encryptPush(sub, text) {   // RFC 8291
  const ua = unb64u(sub.p256dh), auth = unb64u(sub.auth);
  const uaKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: b64u(ua.slice(1, 33)), y: b64u(ua.slice(33, 65)) }, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]), as = rawPub(await crypto.subtle.exportKey("jwk", eph.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(te("WebPush: info\0"), ua, as), 32), salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te("Content-Encoding: aes128gcm\0"), 16), nonce = await hkdf(salt, ikm, te("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(te(text), [2])));
  return cat(salt, [0, 0, 16, 0], [65], as, ct);
}
async function pushOne(env, s, msg, origin, authCache = {}) {
  try {
    const aud = new URL(s.endpoint).origin, auth = authCache[aud] ||= await vapidHeader(env, s.endpoint, origin);
    const r = await fetch(s.endpoint, { method: "POST", headers: { Authorization: auth, "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "172800", Urgency: "high" }, body: await encryptPush(s, JSON.stringify(msg)) });
    if (r.status === 404 || r.status === 410) await run(env, "DELETE FROM push_subs WHERE id=?", s.id);   // phone uninstalled or turned notifications off
    return r.ok;
  } catch (e) { return false; }
}

/* daily clean-up: delete morning-inspection media older than INSPECTION_KEEP_DAYS (keeps the record itself) */
async function cleanup(env) {
  await setup(env);
  const old = await all(env, "SELECT id FROM inspections WHERE purged=0 AND created<? LIMIT 400", now() - INSPECTION_KEEP_DAYS * 864e5);
  for (const r of old) {
    await env.MEDIA.delete([0, 1, 2, 3, 4, 5].map(n => `insp/${r.id}/p${n}`).concat(`insp/${r.id}/v`));
    await run(env, "UPDATE inspections SET purged=1 WHERE id=?", r.id);
  }
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/feed/")) { try { return await feed(env, url, req); } catch (e) { return new Response("Error", { status: 500 }); } }
    if (url.pathname.startsWith("/api/")) {
      try { return await api(req, env, url, ctx); }
      catch (e) { return json({ error: e instanceof E ? e.message : "Something went wrong. Please try again." }, e instanceof E ? e.status : 500); }
    }
    if (!env.ASSETS) return new Response("Not found", { status: 404 });
    const r = await env.ASSETS.fetch(req), t = r.headers.get("Content-Type") || "";
    if (!/text\/html|javascript|manifest/.test(t) && !/\.(js|webmanifest)$/.test(url.pathname)) return r;
    const h = new Headers(r.headers); h.set("Cache-Control", "no-cache, must-revalidate");   // always check for a newer version of the app
    return new Response(r.body, { status: r.status, headers: h });
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(cleanup(env)); }
};
