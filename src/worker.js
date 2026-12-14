/* ELITE RECON — standalone server on Cloudflare.
   Stands in for the Claude artifact runtime: login, shared database (D1),
   photos (R2), live sync (Durable Object) and AI (Anthropic API). */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, updated_by TEXT)`,
  `CREATE INDEX IF NOT EXISTS docs_coll ON docs(coll)`,
  `CREATE INDEX IF NOT EXISTS docs_coll_ts ON docs(coll, json_extract(data, '$.ts'))`,
  `CREATE INDEX IF NOT EXISTS docs_coll_created ON docs(coll, json_extract(data, '$.createdAt'))`,
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', pw TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER NOT NULL, disabled INTEGER NOT NULL DEFAULT 0, aliases TEXT NOT NULL DEFAULT '[]')`,
  `CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS fails (k TEXT PRIMARY KEY, n INTEGER NOT NULL, since INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, content_type TEXT, size INTEGER, created_at INTEGER, created_by TEXT)`,
  `CREATE TABLE IF NOT EXISTS rl (k TEXT PRIMARY KEY, n INTEGER NOT NULL, since INTEGER NOT NULL)`,
];
const SESSION_DAYS = 60;
const enc = new TextEncoder();

let schemaReady = null;
const ensureSchema = env => schemaReady || (schemaReady = env.DB.batch(SCHEMA.map(s => env.DB.prepare(s))).catch(e => { schemaReady = null; throw e; }));

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {status, headers: {"content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers}});
const err = (status, code, message) => json({code, message}, status);
const rid = (n = 20) => { const b = crypto.getRandomValues(new Uint8Array(n)); return [...b].map(x => "abcdefghijklmnopqrstuvwxyz0123456789"[x % 36]).join(""); };
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");

async function hashPw(pw, saltHex){
  const salt = saltHex ? Uint8Array.from(saltHex.match(/../g).map(h => parseInt(h, 16))) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000}, key, 256);
  return {pw: hex(bits), salt: hex(salt)};
}
const sameStr = (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
const cleanEmail = e => String(e || "").trim().toLowerCase();
const okPw = p => typeof p === "string" && p.length >= 8 && p.length <= 200;

function cookieOf(req, name){ const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|; )" + name + "=([^;]+)")); return m ? decodeURIComponent(m[1]) : ""; }
const sessCookie = (token, maxAge) => `er_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

const sha = async s => "h_" + hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function currentUser(req, env){
  const t = cookieOf(req, "er_session"); if (!t || !/^[a-z0-9]{40}$/.test(t)) return null;
  const h = await sha(t);
  const row = await env.DB.prepare("SELECT u.id, u.email, u.name, u.role, u.disabled, u.aliases, s.expires, s.token FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token IN (?, ?)").bind(h, t).first();
  if (!row || row.disabled || row.expires < Date.now()) return null;
  if (row.token === t) await env.DB.prepare("UPDATE sessions SET token = ? WHERE token = ?").bind(h, t).run();   // upgrade a pre-hash session
  row.sid = h; delete row.token;
  return row;
}
async function newSession(env, userId){
  const token = rid(40);
  await env.DB.prepare("INSERT INTO sessions (token, user_id, expires) VALUES (?, ?, ?)").bind(await sha(token), userId, Date.now() + SESSION_DAYS * 864e5).run();
  return token;
}
/* Simple fixed-window counter. Returns true when the limit is already used up. */
async function limited(env, k, max, windowMs){
  const now = Date.now();
  const r = await env.DB.prepare(`INSERT INTO rl (k, n, since) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET
      n = CASE WHEN ? - rl.since > ? THEN 1 ELSE rl.n + 1 END, since = CASE WHEN ? - rl.since > ? THEN ? ELSE rl.since END RETURNING n`).bind(k, now, now, windowMs, now, windowMs, now).first();
  return r && r.n > max;
}
const ipOf = req => req.headers.get("cf-connecting-ip") || "unknown";
const appIdOf = u => { try { const a = JSON.parse(u.aliases || "[]"); return a[0] || u.id; } catch { return u.id; } };
const pubUser = u => ({id: u.id, appId: appIdOf(u), email: u.email, name: u.name, role: u.role});
async function legacyPeople(env){
  const r = await env.DB.prepare("SELECT data FROM docs WHERE path = 'meta/legacyPeople'").first();
  try { return (JSON.parse(r.data).list || []).filter(x => x && x.id); } catch { return []; }
}

const ASSET_ID = /^[A-Za-z0-9_-]{8,64}$/;
function sniffImage(b){
  if (b.length >= 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return "image/jpeg";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return "image/png";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  return null;
}

/* ---------- documents ---------- */
const PATH_RE = /^[A-Za-z0-9_\-.~:@+]{1,200}(\/[A-Za-z0-9_\-.~:@+]{1,200}){0,14}$/;
function splitPath(path){
  if (!PATH_RE.test(path || "")) return null;
  const segs = path.split("/");
  if (segs.length % 2 !== 0) return null; // documents have an even number of segments
  return {coll: segs.slice(0, -1).join("/"), id: segs[segs.length - 1]};
}
const isObj = v => v && typeof v === "object" && !Array.isArray(v);
function deepMerge(base, patch){
  const out = isObj(base) ? {...base} : {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (isObj(v) && v.__delete__ === true) { delete out[k]; continue; }
    out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : isObj(v) ? deepMerge({}, v) : v;
  }
  return out;
}
const stripDeletes = v => isObj(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => !(isObj(x) && x.__delete__ === true)).map(([k, x]) => [k, stripDeletes(x)])) : v;
const FIELD_RE = /^[A-Za-z0-9_.]{1,100}$/;
const OPS = {"==": "=", eq: "=", "!=": "!=", ne: "!=", "<": "<", lt: "<", "<=": "<=", lte: "<=", ">": ">", gt: ">", ">=": ">=", gte: ">="};

/* The board only ever writes these. Anything else is refused. */
const ALLOWED_COLL = /^(cars|tasks|activity|meta|diag|cars\/[A-Za-z0-9_\-]{1,40}\/log)$/;
/* A car whose ARB claim is filed is locked: only comments/history and ARB changes are allowed. */
const LOCK_OK = new Set(["arb", "updatedAt", "updatedBy", "lastCheck", "lastCheckBy", "marketValue", "paint"]);
const locked = car => !!(car && car.arb && car.arb.status === "filed" && !car.archived);
const lockedErr = () => ({status: 409, code: "arb_locked", message: "ARB filed: this car is locked. Only comments can be added."});
async function carNow(env, cur, vin){
  const k = "cars/" + vin; if (cur.has(k)) return cur.get(k);
  const r = await env.DB.prepare("SELECT data FROM docs WHERE path = ?").bind(k).first(); return r ? JSON.parse(r.data) : null;
}
async function checkWrite(env, cur, o, p, data){
  if (!ALLOWED_COLL.test(p.coll)) throw {status: 403, code: "forbidden", message: "That part of the database can't be written."};
  if (p.coll === "cars") {
    const car = await carNow(env, cur, p.id);
    if (locked(car) && (o.op !== "update" || Object.keys(data || {}).some(k => !LOCK_OK.has(k)))) throw lockedErr();
  }
  if (p.coll === "tasks" && o.op !== "delete" && data && typeof data.vin === "string" && data.vin) {
    if (locked(await carNow(env, cur, data.vin))) throw lockedErr();
  }
}
async function notifyHub(env, ctx, paths){
  try { const hub = env.HUB.get(env.HUB.idFromName("main")); ctx.waitUntil(hub.fetch("https://hub/notify", {method: "POST", body: JSON.stringify({paths})})); } catch {}
}

/* Plan several writes, then apply them all at once (all or nothing). Later ops see earlier ones. */
async function planWrites(env, user, ops){
  const now = Date.now(), cur = new Map(), stmts = [], paths = [];
  for (const o of ops) {
    const p = splitPath(o.path); if (!p) throw {status: 400, code: "invalid_request", message: "bad path"};
    await checkWrite(env, cur, o, p, o.data);
    paths.push(o.path);
    if (o.op === "delete") { cur.set(o.path, null); stmts.push(env.DB.prepare("DELETE FROM docs WHERE path = ?").bind(o.path)); continue; }
    if (!isObj(o.data)) throw {status: 400, code: "invalid_request", message: "data must be an object"};
    let next;
    if (o.op === "set") next = stripDeletes(o.data);
    else if (o.op === "update") {
      let base = cur.has(o.path) ? cur.get(o.path) : undefined;
      if (base === undefined) { const r = await env.DB.prepare("SELECT data FROM docs WHERE path = ?").bind(o.path).first(); base = r ? JSON.parse(r.data) : null; }
      if (!base) throw {status: 404, code: "not_found", message: "document does not exist"};
      next = deepMerge(base, o.data);
    } else throw {status: 400, code: "invalid_request", message: "bad op"};
    const body = JSON.stringify(next);
    if (body.length > 1_000_000) throw {status: 413, code: "too_large", message: "document over 1 MB"};
    cur.set(o.path, next);
    stmts.push(env.DB.prepare(`INSERT INTO docs (path, coll, id, data, version, updated_at, updated_by) VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(path) DO UPDATE SET data = excluded.data, version = docs.version + 1, updated_at = excluded.updated_at, updated_by = excluded.updated_by`).bind(o.path, p.coll, p.id, body, now, user.id));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return paths;
}
async function writeDoc(env, user, path, op, data){
  const p = splitPath(path); if (!p) throw {status: 400, code: "invalid_request", message: "bad path"};
  const now = Date.now();
  if (op === "delete") { await env.DB.prepare("DELETE FROM docs WHERE path = ?").bind(path).run(); return {path, deleted: true}; }
  if (!isObj(data)) throw {status: 400, code: "invalid_request", message: "data must be an object"};
  let next;
  if (op === "set") next = stripDeletes(data);
  else if (op === "update") {
    const cur = await env.DB.prepare("SELECT data FROM docs WHERE path = ?").bind(path).first();
    if (!cur) throw {status: 404, code: "not_found", message: "document does not exist"};
    next = deepMerge(JSON.parse(cur.data), data);
  } else throw {status: 400, code: "invalid_request", message: "bad op"};
  const body = JSON.stringify(next);
  if (body.length > 1_000_000) throw {status: 413, code: "too_large", message: "document over 1 MB"};
  await env.DB.prepare(`INSERT INTO docs (path, coll, id, data, version, updated_at, updated_by) VALUES (?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(path) DO UPDATE SET data = excluded.data, version = docs.version + 1, updated_at = excluded.updated_at, updated_by = excluded.updated_by`).bind(path, p.coll, p.id, body, now, user.id).run();
  return {path};
}

async function runQuery(env, q){
  const coll = String(q.coll || "");
  if (!PATH_RE.test(coll) || coll.split("/").length % 2 !== 1) throw {status: 400, code: "invalid_request", message: "bad collection"};
  let sql = "SELECT id, data, version FROM docs WHERE coll = ?"; const args = [coll];
  for (const w of (Array.isArray(q.where) ? q.where.slice(0, 10) : [])) {
    const [f, op, v] = w; if (!FIELD_RE.test(f) || !OPS[op]) throw {status: 400, code: "invalid_request", message: "bad where"};
    sql += ` AND json_extract(data, '$.${f}') ${OPS[op]} ?`; args.push(typeof v === "boolean" ? (v ? 1 : 0) : v);
  }
  if (q.orderBy && FIELD_RE.test(q.orderBy.field || "")) sql += ` ORDER BY json_extract(data, '$.${q.orderBy.field}') ${q.orderBy.dir === "desc" ? "DESC" : "ASC"}`;
  const lim = Math.min(Math.max(parseInt(q.limit) || 1000, 1), 1000); sql += " LIMIT ?"; args.push(lim);
  const r = await env.DB.prepare(sql).bind(...args).all();
  return (r.results || []).map(x => ({id: x.id, data: JSON.parse(x.data), version: x.version}));
}

/* ---------- AI ---------- */
const TIERS = env => ({quick: env.MODEL_QUICK || "claude-haiku-5-5", default: env.MODEL_DEFAULT || "claude-sonnet-5-5", complex: env.MODEL_COMPLEX || "claude-opus-5-5"});
async function runAI(env, body){
  const tiers = TIERS(env), model = tiers[body.modelTier] || tiers.default;
  const IMG_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
  const raw = Array.isArray(body.images) ? body.images.slice(0, 8) : [];
  for (const i of raw) if (!i || typeof i.data !== "string" || i.data.length > 7_000_000 || !/^[A-Za-z0-9+/=]+$/.test(i.data.slice(0, 200)) || (i.type && !IMG_TYPES.includes(i.type))) throw {status: 400, code: "image_rejected", message: "That picture can't be read."};
  const imgs = raw.map(i => ({type: "image", source: {type: "base64", media_type: i.type || "image/jpeg", data: i.data}}));
  const textLen = typeof body.input === "string" ? body.input.length : JSON.stringify(body.input || "").length;
  if (textLen > 200_000) throw {status: 413, code: "too_large", message: "That's too much text for one AI request."};
  if (env.AI_MOCK === "1") return {text: mockAI(body), model: "mock"};
  if (!env.ANTHROPIC_API_KEY) throw {status: 503, code: "sampling_disabled", message: "The AI key isn't set up yet. Add ANTHROPIC_API_KEY in Cloudflare."};
  let messages;
  if (typeof body.input === "string") messages = [{role: "user", content: [...imgs, {type: "text", text: body.input}]}];
  else if (Array.isArray(body.input) && body.input.length) {
    messages = body.input.map(t => ({role: t.role === "assistant" ? "assistant" : "user", content: [{type: "text", text: String(t.content || "")}]}));
    if (imgs.length) messages[messages.length - 1].content.unshift(...imgs);
  } else throw {status: 400, code: "invalid_request", message: "input is required"};
  const res = await fetch("https://api.anthropic.com/v1/messages", {method: "POST", headers: {"x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json"},
    body: JSON.stringify({model, max_tokens: body.modelTier === "complex" ? 8000 : 4000, messages})});
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    const code = res.status === 429 || res.status === 529 ? "rate_limited" : res.status === 401 || res.status === 403 ? "sampling_disabled" : res.status === 400 && /image/i.test(t) ? "image_rejected" : "upstream_error";
    console.log("AI upstream error", res.status, t.slice(0, 500));
    throw {status: res.status === 400 ? 400 : 502, code, message: code === "rate_limited" ? "The AI is busy. Try again in a minute." : "The AI couldn't answer. Try again.", reason: /credit|billing/i.test(t) ? "usage_limit" : undefined};
  }
  const out = await res.json();
  return {text: (out.content || []).filter(c => c.type === "text").map(c => c.text).join(""), model: out.model, truncated: out.stop_reason === "max_tokens"};
}
function mockAI(body){
  const p = typeof body.input === "string" ? body.input : JSON.stringify(body.input);
  if (/PURCHASE CONFIRMATION/.test(p)) return JSON.stringify({vin: "1FA6P8CF5L5100001", year: 2020, make: "Ford", model: "Mustang", trim: "GT", color: "Red", mileage: 12345, auctionName: "Manheim", location: "Manheim Dallas", lane: "online", saleDate: "2026-12-03", saleTime: "2:14 PM", price: 31000, entry: "8-37", workOrder: "123", pickup: "Manheim Dallas, Dallas, TX", pickupCity: "Dallas", ready: false, announcements: null});
  if (/Extract every vehicle from this dealership data/.test(p)) { const body = (p.split("<<<")[1] || "").split(">>>")[0]; const out = []; for (const line of body.split("\n")) { const v = /\b([A-HJ-NPR-Z0-9]{17})\b/.exec(line); if (!v) continue; const st = /stock\s*#?\s*(\w+)/i.exec(line); const mi = /([\d,]{4,7})\s*mi/i.exec(line); out.push({vin: v[1], stock: st ? st[1] : null, year: null, make: null, model: null, trim: null, color: /white/i.test(line) ? "White" : null, mileage: mi ? +mi[1].replace(/,/g, "") : null}); } return JSON.stringify({cars: out}); }
  if (/You sort documents for a used-car dealership/.test(p)) { const v = /\b([A-HJ-NPR-Z0-9]{17})\b/.exec(p.split("Return ONLY JSON")[1] || ""); return JSON.stringify(v ? {kind: "purchase", vin: v[1], stock: null, year: 2020, make: "Ford", model: "Mustang"} : {kind: "safety", vin: "SALWZ2EF0FA519344", stock: "8515", year: 2015, make: "Land Rover", model: "Range Rover Sport"}); }
  if (/Turn this dealership job request into a task/.test(p)) { const m = /Request: "([^"]*)"/.exec(p); const t = m ? m[1] : ""; return JSON.stringify({text: t, assignee: "", due: "", cars: [], carText: /bmw/i.test(t) ? "BMW 540" : "", category: "dealership"}); }
  if (/VIN decoder|decode/i.test(p)) return JSON.stringify({year: 2020, make: "Ford", model: "Mustang", trim: "GT", body: "Coupe", engine: "5.0L V8", drive: "RWD", trans: "Automatic", fuel: "Gasoline"});
  if (/VIN/.test(p) && body.images && body.images.length) return JSON.stringify({vin: "1FA6P8CF5L5100002"});
  return JSON.stringify({ok: true, text: "mock"});
}

/* ---------- nightly cleanup: photos + car log of cars archived 90+ days ago ---------- */
const KEEP_DAYS = 90;
async function cleanup(env){
  await ensureSchema(env);
  const cut = Date.now() - KEEP_DAYS * 864e5;
  const r = await env.DB.prepare("SELECT path, id, data FROM docs WHERE coll = 'cars' AND json_extract(data, '$.archived') = 1 AND json_extract(data, '$.archivedAt') < ? AND json_extract(data, '$.trimmedAt') IS NULL LIMIT 50").bind(cut).all();
  let cars = 0, files = 0;
  for (const row of r.results || []) {
    const car = JSON.parse(row.data);
    const ids = [...new Set(row.data.match(/[a-z0-9]{32}/g) || [])];
    for (const id of ids) {
      const a = await env.DB.prepare("SELECT id FROM assets WHERE id = ?").bind(id).first();
      if (!a) continue;
      await env.FILES.delete(id); await env.DB.prepare("DELETE FROM assets WHERE id = ?").bind(id).run(); files++;
    }
    const n = (car.photos || []).length;
    car.photos = [];
    if (car.safety) { delete car.safety.photoId; delete car.safety.pages; }
    delete car.docs;
    car.trimmedAt = Date.now(); car.trimmedPhotos = n;
    await env.DB.batch([
      env.DB.prepare("UPDATE docs SET data = ?, version = version + 1, updated_at = ? WHERE path = ?").bind(JSON.stringify(car), Date.now(), row.path),
      env.DB.prepare("DELETE FROM docs WHERE coll = ?").bind(`cars/${row.id}/log`),
    ]);
    cars++;
  }
  await env.DB.batch([env.DB.prepare("DELETE FROM sessions WHERE expires < ?").bind(Date.now()), env.DB.prepare("DELETE FROM rl WHERE since < ?").bind(Date.now() - 2 * 864e5), env.DB.prepare("DELETE FROM fails WHERE since < ?").bind(Date.now() - 864e5)]);
  return {cars, files};
}

/* ---------- router ---------- */
export default {
  async scheduled(event, env, ctx){ ctx.waitUntil(cleanup(env)); },
  async fetch(req, env, ctx){
    const url = new URL(req.url), path = url.pathname;
    try {
      if (path === "/api/live") return liveSocket(req, env);
      if (path.startsWith("/api/") || path.startsWith("/_blob/")) {
        await ensureSchema(env);
        if (req.method !== "GET" && req.method !== "HEAD") {
          const o = req.headers.get("origin"), sfs = req.headers.get("sec-fetch-site");
          if ((o && o !== url.origin) || (sfs && sfs !== "same-origin" && sfs !== "none")) return err(403, "forbidden", "cross-site request");
        }
        return await api(req, env, ctx, url, path);
      }
      return env.ASSETS.fetch(req);
    } catch (e) {
      if (e && e.status) return json({code: e.code, message: e.message, reason: e.reason}, e.status);
      console.log("server error", path, String(e && e.stack || e).slice(0, 800));
      return err(500, "server_error", "Something went wrong on the server. Try again.");
    }
  }
};

async function liveSocket(req, env){
  if (req.headers.get("upgrade") !== "websocket") return err(426, "upgrade_required", "websocket only");
  const o = req.headers.get("origin"); if (o && o !== new URL(req.url).origin) return err(403, "forbidden", "cross-site request");
  await ensureSchema(env);
  const u = await currentUser(req, env); if (!u) return err(401, "unauthorized", "sign in");
  return env.HUB.get(env.HUB.idFromName("main")).fetch(req);
}

async function api(req, env, ctx, url, path){
  const body = async () => { try { return await req.json(); } catch { return {}; } };
  /* ----- public: login / setup ----- */
  if (path === "/api/status") {
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
    return json({needsSetup: !n.n, setupReady: !!env.SETUP_CODE, ai: !!env.ANTHROPIC_API_KEY || env.AI_MOCK === "1"});
  }
  if (path === "/api/setup" && req.method === "POST") {
    const b = await body();
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
    if (n.n) return err(409, "exists", "An admin already exists. Sign in instead.");
    if (await limited(env, "setup:" + ipOf(req), 10, 3600e3)) return err(429, "locked", "Too many tries. Wait an hour.");
    if (!env.SETUP_CODE || !sameStr(String(b.code || ""), env.SETUP_CODE)) return err(403, "bad_code", "That setup code isn't right.");
    const email = cleanEmail(b.email), name = String(b.name || "").trim().slice(0, 60);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name || !okPw(b.password)) return err(400, "invalid", "Name, a real email and a password of 8+ characters are needed.");
    const h = await hashPw(b.password), id = "u_" + rid(16);
    await env.DB.prepare("INSERT INTO users (id, email, name, role, pw, salt, created_at) VALUES (?, ?, ?, 'admin', ?, ?, ?)").bind(id, email, name, h.pw, h.salt, Date.now()).run();
    const token = await newSession(env, id);
    return json({user: {id, appId: id, email, name, role: "admin"}}, 200, {"set-cookie": sessCookie(token, SESSION_DAYS * 86400)});
  }
  if (path === "/api/login" && req.method === "POST") {
    const b = await body(), email = cleanEmail(b.email);
    if (await limited(env, "login:" + ipOf(req), 30, 15 * 60e3)) return err(429, "locked", "Too many sign-in tries from this network. Wait 15 minutes.");
    const f = await env.DB.prepare("SELECT n, since FROM fails WHERE k = ?").bind(email).first();
    if (f && f.n >= 8 && Date.now() - f.since < 15 * 60e3) return err(429, "locked", "Too many wrong tries. Wait 15 minutes or ask the admin to reset your password.");
    const u = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
    const h = u ? await hashPw(String(b.password || ""), u.salt) : await hashPw("x");
    if (!u || u.disabled || !sameStr(h.pw, u.pw)) {
      await env.DB.prepare("INSERT INTO fails (k, n, since) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = CASE WHEN ? - fails.since > 900000 THEN 1 ELSE fails.n + 1 END, since = CASE WHEN ? - fails.since > 900000 THEN ? ELSE fails.since END").bind(email, Date.now(), Date.now(), Date.now(), Date.now()).run();
      return err(401, "bad_login", "Wrong email or password.");
    }
    await env.DB.prepare("DELETE FROM fails WHERE k = ?").bind(email).run();
    const token = await newSession(env, u.id);
    return json({user: pubUser(u)}, 200, {"set-cookie": sessCookie(token, SESSION_DAYS * 86400)});
  }
  if (path === "/api/logout" && req.method === "POST") {
    const t = cookieOf(req, "er_session"); if (t) await env.DB.prepare("DELETE FROM sessions WHERE token IN (?, ?)").bind(await sha(t), t).run();
    return json({ok: true}, 200, {"set-cookie": sessCookie("", 0)});
  }

  /* ----- everything else needs a signed-in user ----- */
  const user = await currentUser(req, env);
  if (!user) return err(401, "unauthorized", "Sign in to continue.");
  const admin = user.role === "admin";

  if (path === "/api/me") return json({user: pubUser(user)});
  if (path === "/api/password" && req.method === "POST") {
    const b = await body(); const u = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
    if (await limited(env, "pwtry:" + user.id, 10, 3600e3)) return err(429, "locked", "Too many tries. Wait an hour.");
    const h0 = await hashPw(String(b.current || ""), u.salt);
    if (!sameStr(h0.pw, u.pw)) return err(403, "bad_login", "Your current password isn't right.");
    if (!okPw(b.password)) return err(400, "invalid", "Use at least 8 characters.");
    if (await limited(env, "pw:" + user.id, 10, 3600e3)) return err(429, "locked", "Too many tries. Wait an hour.");
    const h = await hashPw(b.password);
    await env.DB.batch([env.DB.prepare("UPDATE users SET pw = ?, salt = ? WHERE id = ?").bind(h.pw, h.salt, user.id), env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND token != ?").bind(user.id, user.sid)]);
    return json({ok: true});
  }
  if (path === "/api/people") {
    const r = await env.DB.prepare("SELECT id, name, email, role, disabled, aliases FROM users ORDER BY name").all();
    const out = [], seen = new Set();
    for (const x of r.results || []) {
      if (x.disabled) continue;
      const ids = [x.id, ...JSON.parse(x.aliases || "[]")]; ids.forEach(i => seen.add(i));
      out.push({id: appIdOf(x), name: x.name});
      for (const a of ids) if (a !== appIdOf(x)) out.push({id: a, name: x.name, legacy: true});
    }
    for (const l of await legacyPeople(env)) if (!seen.has(l.id)) out.push({id: l.id, name: l.name || "", legacy: true});
    return json({people: out});
  }
  if (path === "/api/users" && req.method === "GET") {
    if (!admin) return err(403, "forbidden", "Only the admin can manage the team.");
    const r = await env.DB.prepare("SELECT id, name, email, role, disabled, aliases FROM users ORDER BY created_at").all();
    const linked = new Set(); (r.results || []).forEach(x => JSON.parse(x.aliases || "[]").forEach(a => linked.add(a)));
    return json({users: (r.results || []).map(x => ({id: x.id, name: x.name, email: x.email, role: x.role, disabled: !!x.disabled, linked: JSON.parse(x.aliases || "[]").length > 0})),
      legacy: (await legacyPeople(env)).filter(l => !linked.has(l.id))});
  }
  if (path === "/api/users" && req.method === "POST") {
    if (!admin) return err(403, "forbidden", "Only the admin can manage the team.");
    const b = await body(), op = b.op;
    if (op === "add") {
      const email = cleanEmail(b.email), name = String(b.name || "").trim().slice(0, 60);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name || !okPw(b.password)) return err(400, "invalid", "Name, a real email and a temporary password of 8+ characters are needed.");
      const h = await hashPw(b.password), id = "u_" + rid(16);
      try { await env.DB.prepare("INSERT INTO users (id, email, name, role, pw, salt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(id, email, name, b.role === "admin" ? "admin" : "member", h.pw, h.salt, Date.now()).run(); }
      catch { return err(409, "exists", "Someone already uses that email."); }
      return json({ok: true, id});
    }
    const target = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(String(b.id || "")).first();
    if (!target) return err(404, "not_found", "No such person.");
    if (op === "reset") { if (!okPw(b.password)) return err(400, "invalid", "Use at least 8 characters."); const h = await hashPw(b.password); await env.DB.batch([env.DB.prepare("DELETE FROM fails WHERE k = ?").bind(target.email), env.DB.prepare("UPDATE users SET pw = ?, salt = ? WHERE id = ?").bind(h.pw, h.salt, target.id), env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(target.id)]); return json({ok: true}); }
    if (op === "disable" || op === "enable") { if (target.id === user.id) return err(400, "invalid", "You can't turn off your own account."); await env.DB.batch([env.DB.prepare("UPDATE users SET disabled = ? WHERE id = ?").bind(op === "disable" ? 1 : 0, target.id), env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(target.id)]); return json({ok: true}); }
    if (op === "role") { if (target.id === user.id) return err(400, "invalid", "You can't change your own role."); await env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(b.role === "admin" ? "admin" : "member", target.id).run(); return json({ok: true}); }
    if (op === "alias") { const taken = await env.DB.prepare("SELECT u.id FROM users u, json_each(u.aliases) a WHERE u.id != ? AND a.value = ?").bind(target.id, String((b.aliases || [])[0] || "~")).first(); if (taken) return err(409, "exists", "That old-board person is already linked to someone."); const al = (Array.isArray(b.aliases) ? b.aliases : []).filter(a => /^u_[A-Za-z0-9]{6,40}$/.test(a)).slice(0, 10); await env.DB.prepare("UPDATE users SET aliases = ? WHERE id = ?").bind(JSON.stringify(al), target.id).run(); return json({ok: true}); }
    return err(400, "invalid", "Unknown action.");
  }

  /* database */
  if (path === "/api/doc" && req.method === "GET") {
    const p = url.searchParams.get("path"); if (!splitPath(p)) return err(400, "invalid_request", "bad path");
    const r = await env.DB.prepare("SELECT id, data, version FROM docs WHERE path = ?").bind(p).first();
    return json(r ? {exists: true, id: r.id, data: JSON.parse(r.data), version: r.version} : {exists: false, id: p.split("/").pop()});
  }
  if (path === "/api/write" && req.method === "POST") {
    const b = await body(); const ops = Array.isArray(b.ops) ? b.ops.slice(0, 50) : [b];
    const paths = await planWrites(env, user, ops);
    await notifyHub(env, ctx, paths);
    return json({ok: true});
  }
  if (path === "/api/query" && req.method === "POST") return json({docs: await runQuery(env, await body())});

  /* photos and files */
  if (path === "/api/assets" && req.method === "POST") {
    if (Number(req.headers.get("content-length") || 0) > 20 * 1024 * 1024) return err(413, "too_large", "Files must be under 20 MB.");
    if (await limited(env, "up:" + user.id, 600, 3600e3)) return err(429, "rate_limited", "Too many uploads this hour. Try again later.");
    const data = await req.arrayBuffer(); if (data.byteLength > 20 * 1024 * 1024) return err(413, "too_large", "Files must be under 20 MB.");
    const type = sniffImage(new Uint8Array(data, 0, Math.min(16, data.byteLength)));
    if (!type) return err(415, "unsupported", "Only photos (JPEG, PNG, WebP, GIF) can be uploaded.");
    const id = rid(32);
    await env.FILES.put(id, data, {httpMetadata: {contentType: type}});
    await env.DB.prepare("INSERT INTO assets (id, content_type, size, created_at, created_by) VALUES (?, ?, ?, ?, ?)").bind(id, type, data.byteLength, Date.now(), user.id).run();
    return json({id, url: "/_blob/" + id, sizeBytes: data.byteLength, contentType: type});
  }
  if (path === "/api/assets" && req.method === "GET") {
    const r = await env.DB.prepare("SELECT id, content_type, size, created_at FROM assets ORDER BY created_at DESC LIMIT 1000").all();
    return json({assets: (r.results || []).map(a => ({id: a.id, url: "/_blob/" + a.id, sizeBytes: a.size, contentType: a.content_type, createdAt: a.created_at})), usage: {}});
  }
  if (path.startsWith("/api/assets/") && req.method === "DELETE") {
    const id = decodeURIComponent(path.slice(12)); if (!ASSET_ID.test(id)) return err(400, "invalid_request", "bad id");
    await env.FILES.delete(id); await env.DB.prepare("DELETE FROM assets WHERE id = ?").bind(id).run(); return json({ok: true});
  }
  if (path.startsWith("/_blob/")) {
    const id = decodeURIComponent(path.slice(7)); if (!ASSET_ID.test(id)) return new Response("Not found", {status: 404});
    const o = await env.FILES.get(id);
    if (!o) return new Response("Not found", {status: 404});
    const ct = o.httpMetadata && o.httpMetadata.contentType || "", safe = /^image\/(jpeg|png|webp|gif)$/.test(ct);
    return new Response(o.body, {headers: {"content-type": safe ? ct : "application/octet-stream", ...(safe ? {} : {"content-disposition": "attachment"}), "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "cross-origin-resource-policy": "same-origin"}});
  }

  /* AI */
  if (path === "/api/ai" && req.method === "POST") {
    if (Number(req.headers.get("content-length") || 0) > 40 * 1024 * 1024) return err(413, "too_large", "That's too much to send to the AI at once.");
    if (await limited(env, "ai:h:" + user.id, 150, 3600e3) || await limited(env, "ai:d:" + user.id, 800, 864e5)) return err(429, "rate_limited", "AI limit reached for now. Try again later, or fill it in by hand.");
    return json(await runAI(env, await body()));
  }

  /* admin: bring data over from the Claude board */
  if (path === "/api/admin/import" && req.method === "POST") {
    if (!admin) return err(403, "forbidden", "Only the admin can import.");
    const b = await body(); let n = 0, a = 0;
    for (const d of (Array.isArray(b.docs) ? b.docs : [])) { const sp = splitPath(d.path); if (sp && ALLOWED_COLL.test(sp.coll) && isObj(d.data)) { await writeDoc(env, user, d.path, "set", d.data); n++; } }
    for (const f of (Array.isArray(b.assets) ? b.assets : [])) {
      if (!ASSET_ID.test(f.id || "") || typeof f.data !== "string") continue;
      const bytes = Uint8Array.from(atob(f.data), c => c.charCodeAt(0)), ft = sniffImage(bytes.subarray(0, 16)); if (!ft) continue;
      await env.FILES.put(f.id, bytes, {httpMetadata: {contentType: ft}});
      await env.DB.prepare("INSERT OR REPLACE INTO assets (id, content_type, size, created_at, created_by) VALUES (?, ?, ?, ?, ?)").bind(f.id, ft, bytes.byteLength, Date.now(), user.id).run(); a++;
    }
    if (b.linkMe && /^u_[A-Za-z0-9]{6,40}$/.test(b.linkMe)) await env.DB.prepare("UPDATE users SET aliases = ? WHERE id = ?").bind(JSON.stringify([b.linkMe]), user.id).run();
    if (n) await notifyHub(env, ctx, ["*"]);
    return json({ok: true, docs: n, assets: a});
  }
  return err(404, "not_found", "No such endpoint.");
}

/* ---------- live sync: one hub every open board connects to ---------- */
export class Hub {
  constructor(state){ this.state = state; }
  async fetch(req){
    const url = new URL(req.url);
    if (url.pathname === "/notify") {
      const {paths} = await req.json().catch(() => ({paths: []}));
      const msg = JSON.stringify({t: "change", paths});
      for (const ws of this.state.getWebSockets()) { try { ws.send(msg); } catch {} }
      return new Response("ok");
    }
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    pair[1].send(JSON.stringify({t: "hello"}));
    return new Response(null, {status: 101, webSocket: pair[0]});
  }
  webSocketMessage(ws, m){ if (m === "ping") try { ws.send("pong"); } catch {} }
  webSocketClose(ws){ try { ws.close(); } catch {} }
  webSocketError(){}
}
