/* ELITE RECON standalone — stands in for window.claude so the same board runs on Cloudflare.
   Provides: db (live), user, assets, sample (AI), permissions, plus login and team screens. */
(() => {
  "use strict";
  const J = (r) => r.json().catch(() => ({}));
  const call = async (path, opt = {}) => {
    const r = await fetch(path, {credentials: "same-origin", ...opt, headers: {"content-type": "application/json", ...(opt.headers || {})}});
    const b = await J(r);
    if (r.status === 401 && !path.startsWith("/api/login") && !path.startsWith("/api/setup")) { signedOut(); }
    if (!r.ok) { const e = new Error(b.message || "Request failed"); e.code = b.code || "error"; e.reason = b.reason; e.status = r.status; throw e; }
    return b;
  };
  const post = (path, body) => call(path, {method: "POST", body: JSON.stringify(body || {})});
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));

  let me = null; let resolveReady; const ready = new Promise(r => resolveReady = r);

  /* ================= database ================= */
  const subs = new Set();
  const collOf = p => p.split("/").slice(0, -1).join("/");
  const docSnap = (id, b) => ({id, exists: !!b.exists, data: () => b.exists ? structuredClone(b.data) : undefined, metadata: {fromCache: false}});
  const querySnap = docs => { const d = docs.map(x => ({id: x.id, exists: true, data: () => structuredClone(x.data), metadata: {fromCache: false}})); return {docs: d, size: d.length, empty: !d.length, metadata: {fromCache: false}, forEach: f => d.forEach(f)}; };

  class DocRef {
    constructor(path){ this.path = path; this.id = path.split("/").pop(); }
    async get(){ return docSnap(this.id, await call("/api/doc?path=" + encodeURIComponent(this.path))); }
    async set(data){ await write([{op: "set", path: this.path, data: plain(data)}]); }
    async update(data){ await write([{op: "update", path: this.path, data: plain(data)}]); }
    async delete(){ await write([{op: "delete", path: this.path}]); }
    collection(name){ return new Query(this.path + "/" + name); }
    onSnapshot(ok, bad){ return subscribe({kind: "doc", path: this.path, coll: collOf(this.path), load: () => this.get(), ok, bad}); }
  }
  class Query {
    constructor(coll, q = {}){ this.coll = coll; this.q = {where: [], ...q}; this.path = coll; }
    doc(id){ return new DocRef(this.coll + "/" + (id || Math.random().toString(36).slice(2, 12) + Date.now().toString(36))); }
    where(f, op, v){ return new Query(this.coll, {...this.q, where: [...this.q.where, [f, op, v]]}); }
    orderBy(field, dir = "asc"){ return new Query(this.coll, {...this.q, orderBy: {field, dir}}); }
    limit(n){ return new Query(this.coll, {...this.q, limit: n}); }
    async get(){ const b = await post("/api/query", {coll: this.coll, ...this.q}); return querySnap(b.docs || []); }
    async add(data){ const ref = this.doc(); await ref.set(data); return ref; }
    onSnapshot(ok, bad){ return subscribe({kind: "query", path: this.coll, coll: this.coll, load: () => this.get(), ok, bad}); }
  }
  const plain = v => JSON.parse(JSON.stringify(v === undefined ? {} : v));
  const sig = s => s.docs ? JSON.stringify(s.docs.map(d => [d.id, d.data()])) : JSON.stringify([s.exists, s.data()]);

  function subscribe(s){
    s.last = null; s.alive = true; s.busy = false; s.again = false;
    s.refresh = async (first) => {
      if (!s.alive) return; if (s.busy) { s.again = true; return; }
      s.busy = true;
      try {
        const snap = await s.load(); const k = sig(snap);
        if (s.alive && k !== s.last) { s.last = k; try { s.ok(snap); } catch (e) { console.error(e); } }
      } catch (e) { if (first && s.alive && s.bad) { s.alive = false; subs.delete(s); s.bad(e); return; } }
      finally { s.busy = false; }
      if (s.again) { s.again = false; s.refresh(); }
    };
    subs.add(s); s.refresh(true); live.start();
    return () => { s.alive = false; subs.delete(s); };
  }
  const touches = (s, path) => path === "*" || s.path === path || s.coll === collOf(path) || (s.kind === "query" && collOf(path) === s.coll);
  let pending = new Set(), flushT = 0;
  function changed(paths){
    for (const p of paths) pending.add(p);
    clearTimeout(flushT); flushT = setTimeout(() => { const ps = [...pending]; pending.clear(); for (const s of subs) if (ps.some(p => touches(s, p))) s.refresh(); }, 80);
  }
  const refreshAll = () => { for (const s of subs) s.refresh(); };
  /* Writes made in the same moment (a change + its history entry) go to the server together and save all-or-nothing. */
  let wq = [], wt = null;
  function write(ops){
    return new Promise((ok, bad) => {
      wq.push({ops, ok, bad});
      if (!wt) wt = Promise.resolve().then(() => new Promise(r => setTimeout(r, 0))).then(async () => {
        const batch = wq; wq = []; wt = null;
        const all = batch.flatMap(x => x.ops);
        const send = async list => { await post("/api/write", {ops: list}); changed(list.map(o => o.path)); };
        try {
          if (all.length <= 50) { await send(all); batch.forEach(x => x.ok()); }
          else for (const x of batch) { try { await send(x.ops); x.ok(); } catch (e) { x.bad(e); } }
        } catch (e) {
          if (batch.length === 1) { batch[0].bad(e); return; }
          for (const x of batch) { try { await send(x.ops); x.ok(); } catch (e2) { x.bad(e2); } }   /* one bad op must not sink the others */
        }
      });
    });
  }

  /* live connection: a WebSocket tells every open board what changed; polling covers any gap */
  const live = {
    ws: null, tries: 0, timer: 0, poll: 0, ping: 0, on: false,
    start(){ if (this.on) return; this.on = true; this.connect(); this.poll = setInterval(() => { if (!this.ws || this.ws.readyState !== 1) refreshAll(); }, 15000); },
    connect(){
      if (!me) return;
      try { this.ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/api/live"); } catch { return this.retry(); }
      this.ws.onopen = () => { if (this.tries) refreshAll(); this.tries = 0; clearInterval(this.ping); this.ping = setInterval(() => { try { this.ws.send("ping"); } catch {} }, 25000); };
      this.ws.onmessage = e => { if (e.data === "pong") return; try { const m = JSON.parse(e.data); if (m.t === "change") changed(m.paths || []); } catch {} };
      this.ws.onclose = () => { clearInterval(this.ping); this.retry(); };
      this.ws.onerror = () => {};
    },
    retry(){ clearTimeout(this.timer); const d = [1, 2, 5, 10, 20, 30][Math.min(this.tries++, 5)] * 1000; this.timer = setTimeout(() => this.connect(), d); },
    kick(){ if (!this.ws || this.ws.readyState > 1) { clearTimeout(this.timer); this.tries = Math.max(this.tries, 1); this.connect(); } refreshAll(); }
  };
  addEventListener("online", () => live.kick());
  document.addEventListener("visibilitychange", () => { if (!document.hidden) live.kick(); });
  addEventListener("pageshow", e => { if (e.persisted) live.kick(); });

  const db = {doc: p => new DocRef(p), collection: c => new Query(c)};

  /* ================= people ================= */
  let peopleCache = null;
  const people = async (fresh) => { if (!peopleCache || fresh) peopleCache = (await call("/api/people")).people || []; return peopleCache; };
  const user = {
    id: async () => me.appId,
    me: async () => ({id: me.appId, name: me.name, email: me.email}),
    profiles: async ids => { const ps = await people(); const out = {}; for (const id of ids || []) { const p = ps.find(x => x.id === id); if (p) out[id] = {id, name: p.name}; } return out; },
    search: async q => { const ps = await people(); q = String(q || "").toLowerCase(); return ps.filter(p => !p.legacy && (!q || p.name.toLowerCase().includes(q))).map(p => ({id: p.id, name: p.name})); },
  };

  /* ================= photos ================= */
  const assets = {
    upload: async (blob, opt = {}) => {
      const r = await fetch("/api/assets", {method: "POST", credentials: "same-origin", headers: {"content-type": opt.type || blob.type || "application/octet-stream"}, body: blob});
      const b = await J(r); if (!r.ok) { const e = new Error(b.message || "Upload failed"); e.code = b.code || "upload_failed"; throw e; } return b;
    },
    list: async () => call("/api/assets"),
    delete: async id => { await call("/api/assets/" + encodeURIComponent(id), {method: "DELETE"}); },
  };

  /* ================= AI ================= */
  const b64 = blob => new Promise((ok, bad) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(",")[1]); fr.onerror = bad; fr.readAsDataURL(blob); });
  async function ask(input, opt = {}){
    const images = [];
    for (const im of (opt.images || []).slice(0, 8)) images.push({type: im.type || "image/jpeg", data: await b64(im)});
    const r = await fetch("/api/ai", {method: "POST", credentials: "same-origin", signal: opt.signal, headers: {"content-type": "application/json"}, body: JSON.stringify({input, images, modelTier: opt.modelTier || "default"})});
    const b = await J(r);
    if (!r.ok) throw {code: b.code || "upstream_error", message: b.message || "AI request failed", reason: b.reason};
    if (opt.onText) try { opt.onText({text: b.text, delta: b.text}); } catch {}
    return {text: b.text || "", truncated: !!b.truncated, modelApplied: b.model};
  }
  function parseJSON(t){
    t = String(t || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
    try { return JSON.parse(t); } catch {}
    const s = Math.min(...["{", "["].map(c => t.indexOf(c)).filter(i => i >= 0));
    const e = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
    if (isFinite(s) && e > s) { try { return JSON.parse(t.slice(s, e + 1)); } catch {} }
    throw {code: "bad_output", message: "The AI answer wasn't readable."};
  }
  const sample = (input, opt) => ask(input, opt);
  sample.json = async (input, opt = {}) => {
    const hint = "\n\nAnswer with only valid JSON. No explanation, no code fences.";
    const inp = typeof input === "string" ? input + hint : Array.isArray(input) ? input.map((t, i) => i === input.length - 1 ? {...t, content: t.content + hint} : t) : input;
    return parseJSON((await ask(inp, opt)).text);
  };
  sample.limits = async () => ({images: {maxCount: 8, maxBytes: 5 * 1024 * 1024, types: ["image/jpeg", "image/png", "image/webp", "image/gif"]}, modelTiers: ["quick", "default", "complex"]});

  const permissions = {
    state: async n => n ? "granted" : {sample: "granted", db: "granted", user: "granted", assets: "granted"},
    request: async () => ({sample: "granted", db: "granted", user: "granted", assets: "granted"}),
    manage: async () => {},
  };

  const API = {db, user, assets, sample, permissions};
  window.claude = {use: async name => { await ready; return API[name] || null; }};

  /* ================= login screen ================= */
  const css = `
  #erGate{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:20px;background:#f5f6f8;font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#17212e}
  #erGate .erCard{width:100%;max-width:380px;background:#fff;border:1px solid #e2e6eb;border-radius:14px;padding:26px 22px;box-shadow:0 10px 30px rgba(20,30,50,.08)}
  #erGate .erBrand{display:flex;align-items:center;gap:10px;font-weight:800;letter-spacing:.06em;font-size:18px;margin-bottom:4px}
  #erGate .erMark{width:30px;height:30px;border-radius:8px;background:#151c26;color:#fff;display:grid;place-items:center;font-size:13px}
  #erGate p{margin:0 0 16px;color:#687587;font-size:14px}
  #erGate label{display:block;font-size:13px;font-weight:600;margin:12px 0 5px}
  #erGate input{width:100%;box-sizing:border-box;font:inherit;font-size:16px;padding:11px 12px;border:1px solid #cfd6de;border-radius:9px;background:#fff;color:#17212e}
  #erGate input:focus{outline:2px solid #2659dc;outline-offset:-1px;border-color:#2659dc}
  #erGate button{width:100%;margin-top:18px;font:inherit;font-weight:700;padding:12px;border:0;border-radius:9px;background:#2659dc;color:#fff;cursor:pointer}
  #erGate button:disabled{opacity:.6}
  #erGate .erPwWrap{position:relative}
  #erGate .erPwWrap input{padding-right:70px}
  #erGate button.erEye{position:absolute;right:6px;top:50%;transform:translateY(-50%);width:auto;margin:0;padding:6px 10px;background:transparent;color:#2659dc;font-size:14px;font-weight:600;border-radius:7px}
  #erGate button.erEye:focus-visible{outline:2px solid #2659dc}
  #erGate .erMsg{min-height:20px;margin-top:10px;color:#b83e3e;font-size:13px}
  #erGate .erFoot{margin-top:14px;font-size:12px;color:#8a95a3;text-align:center}
  #erTeamList,#erAdd,.erTeam .note{padding-left:18px;padding-right:18px}
  .erTeam .note{padding-bottom:16px}
  .erTeam .field{min-width:0}.erTeam .field input,.erTeam .field select{width:100%;box-sizing:border-box}
  .erTeam .row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-top:1px solid var(--line,#e2e6eb);flex-wrap:wrap}
  .erTeam .row:first-child{border-top:0}
  #erAdd button[type=submit]{background:var(--accent,#2659dc);color:#fff;border:0;border-radius:9px;padding:11px 14px;font-weight:700;min-height:44px}
  #erGate .erFoot{border-top:0}
  .erTeam .who b{display:block}.erTeam .who span{font-size:13px;color:var(--muted,#687587)}
  .erTeam .acts{display:flex;gap:6px;flex-wrap:wrap}
  .erTeam .acts button{padding:6px 10px;font-size:13px}
  .erTeam form{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px;margin-top:12px;align-items:end}
  .erTeam input,.erTeam select{font-size:16px}
  .erTeam .note{font-size:13px;color:var(--muted,#687587);margin-top:6px}
  .erOff{opacity:.55}`;
  const st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);

  function gate(mode, msg){
    let g = document.getElementById("erGate");
    if (!g) { g = document.createElement("div"); g.id = "erGate"; document.body.appendChild(g); }
    const setup = mode === "setup";
    g.innerHTML = `<form class="erCard" autocomplete="on">
      <div class="erBrand"><span class="erMark">ER</span>ELITE RECON</div>
      <p>${setup ? "First time here. Create the admin account. Password: 8+ characters." : "Sign in to the recon board."}</p>
      ${setup ? `<label for="erName">Your name</label><input id="erName" autocomplete="name" required maxlength="60">` : ""}
      <label for="erEmail">Email</label><input id="erEmail" type="email" autocomplete="username" autocapitalize="off" required>
      <label for="erPw">Password</label><div class="erPwWrap"><input id="erPw" type="password" autocomplete="${setup ? "new-password" : "current-password"}" required minlength="${setup ? 8 : 1}"><button type="button" class="erEye" aria-label="Show password" aria-pressed="false">Show</button></div>
      ${setup ? `<label for="erCode">Setup code</label><input id="erCode" autocomplete="off" required>` : ""}
      <button type="submit">${setup ? "Create admin account" : "Sign in"}</button>
      <div class="erMsg" role="alert">${esc(msg || "")}</div>
      <div class="erFoot">${setup ? "The setup code is the SETUP_CODE you saved in Cloudflare." : "Forgot your password? Ask the admin to reset it."}</div>
    </form>`;
    const f = g.querySelector("form"), m = g.querySelector(".erMsg"), btn = g.querySelector('button[type="submit"]');
    const eye = g.querySelector(".erEye"), pw = g.querySelector("#erPw");
    eye.onclick = () => { const show = pw.type === "password"; pw.type = show ? "text" : "password"; eye.textContent = show ? "Hide" : "Show"; eye.setAttribute("aria-pressed", String(show)); eye.setAttribute("aria-label", show ? "Hide password" : "Show password"); pw.focus(); };
    setTimeout(() => (g.querySelector(setup ? "#erName" : "#erEmail") || {}).focus?.(), 30);
    f.onsubmit = async e => {
      e.preventDefault(); btn.disabled = true; m.textContent = "";
      try {
        const body = {email: f.querySelector("#erEmail").value, password: f.querySelector("#erPw").value};
        if (setup) { body.name = f.querySelector("#erName").value; body.code = f.querySelector("#erCode").value; }
        const b = await post(setup ? "/api/setup" : "/api/login", body);
        if (me) { location.reload(); return; } // signed back in after a timeout: reload cleanly
        setMe(b.user); g.remove();
      } catch (er) { m.textContent = er.message || "Couldn't sign in."; btn.disabled = false; }
    };
  }
  function setMe(u){ me = {...u, appId: u.appId || u.id}; resolveReady(); setTimeout(teamUI, 0); setTimeout(checkMissingPhotos, 4000); }
  /* Admin only: if cars point at photos that aren't stored here yet, offer the import right on screen */
  async function checkMissingPhotos(){
    if (!me || me.role !== "admin" || document.getElementById("erPhotoBar")) return;
    try {
      const cs = (await post("/api/query", {coll: "cars", limit: 1000})).docs || [];
      const want = new Set(); for (const c of cs) { const d = c.data || {}; (d.photos || []).forEach(p => p && p.id && want.add(p.id)); (d.docs || []).forEach(p => p && p.id && want.add(p.id)); if (d.safety) { if (d.safety.photoId) want.add(d.safety.photoId); (d.safety.pages || []).forEach(x => x && want.add(typeof x === "string" ? x : x.id)); } }
      const have = new Set(((await call("/api/assets")).assets || []).map(a => a.id));
      const miss = [...want].filter(id => !have.has(id)).length; if (!miss) return;
      const bar = document.createElement("div"); bar.id = "erPhotoBar";
      bar.style.cssText = "position:fixed;left:12px;right:12px;bottom:calc(84px + env(safe-area-inset-bottom));max-width:620px;margin:0 auto;z-index:9000;background:#17212e;color:#fff;border-radius:12px;padding:12px 14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;box-shadow:0 10px 30px rgba(0,0,0,.25);font:14px -apple-system,BlinkMacSystemFont,sans-serif";
      bar.innerHTML = `<span style="flex:1 1 220px" id="erPhotoMsg">${miss} photo${miss === 1 ? "" : "s"} from the old board ${miss === 1 ? "isn't" : "aren't"} here yet. Pick the <b>elite-recon-photos</b> file to bring them over.</span><label style="background:#2659dc;color:#fff;border-radius:9px;padding:10px 14px;font-weight:700;cursor:pointer;min-height:44px;display:inline-flex;align-items:center">Import photos<input type="file" accept=".json,application/json" hidden></label><button type="button" aria-label="Hide" style="background:transparent;color:#cfd6de;border:0;font-size:20px;min-width:44px;min-height:44px;cursor:pointer">✕</button>`;
      document.body.appendChild(bar);
      bar.querySelector("button").onclick = () => bar.remove();
      bar.querySelector("input").onchange = e => { const f = e.target.files[0]; e.target.value = ""; if (f) runImport(f, document.getElementById("erPhotoMsg")); };
    } catch {}
  }
  let outShown = false;
  function signedOut(){ if (outShown || !me) return; outShown = true; gate("login", "You were signed out. Sign in again."); }

  async function boot(){
    try { const b = await call("/api/me"); setMe(b.user); return; } catch (e) { if (e.status !== 401) { /* offline or server down */ } }
    let s = {}; try { s = await (await fetch("/api/status")).json(); } catch {}
    gate(s.needsSetup ? "setup" : "login", s.needsSetup && !s.setupReady ? "Setup isn't ready: add a SETUP_CODE secret in Cloudflare first." : "");
  }
  if (document.body) boot(); else document.addEventListener("DOMContentLoaded", boot);

  /* ================= account + team panel in Settings ================= */
  function teamUI(){
    const scr = document.getElementById("settingsScreen"); if (!scr) return;
    const acct = scr.querySelector("section.panel"); if (!acct || document.getElementById("erAcct")) return;
    acct.insertAdjacentHTML("beforeend", `<div class="settingrow" id="erAcct"><div><h3>Password &amp; sign out</h3><p>${esc(me.email)}</p></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="secondary" id="erPwBtn">Change password</button><button type="button" class="secondary" id="erOut">Sign out</button></div></div>`);
    document.getElementById("erOut").onclick = async () => { try { await post("/api/logout"); } catch {} location.reload(); };
    document.getElementById("erPwBtn").onclick = async () => {
      const cur = prompt("Current password"); if (cur == null) return;
      const nw = prompt("New password (8+ characters)"); if (nw == null) return;
      try { await post("/api/password", {current: cur, password: nw}); toast("Password changed."); } catch (e) { toast(e.message); }
    };
    if (me.role !== "admin") return;
    acct.insertAdjacentHTML("afterend", `<section class="panel erTeam" id="erTeam" style="margin-top:16px"><div class="panelhead"><h2>Team</h2></div>
      <div id="erTeamList"></div>
      <form id="erAdd"><div class="field"><label for="erAName">Name</label><input id="erAName" required maxlength="60"></div>
        <div class="field"><label for="erAEmail">Email</label><input id="erAEmail" type="email" required autocapitalize="off"></div>
        <div class="field"><label for="erAPw">Temporary password</label><input id="erAPw" required minlength="8"></div>
        <div class="field" id="erALegWrap" hidden><label for="erALeg">Same person on the old board</label><select id="erALeg"></select></div>
        <button type="submit">Add person</button></form>
      <div class="note">Send them the link, their email and the temporary password. They can change it in Settings.</div>
      <div class="settingrow" id="erImpRow" style="margin-top:8px"><div><h3>Bring over the old board</h3><p id="erImpTxt">Pick the elite-recon-import file. Copies every car, photo, task and history entry.</p></div>
        <label class="secondary erImpBtn" style="cursor:pointer;display:inline-flex;align-items:center;min-height:44px;padding:0 14px;border:1px solid var(--line,#e2e6eb);border-radius:9px;font-weight:600">Import file<input type="file" id="erImpFile" accept=".json,application/json" hidden></label></div></section>`);
    document.getElementById("erImpFile").onchange = e => { const f = e.target.files[0]; e.target.value = ""; if (f) runImport(f); };
    document.getElementById("erAdd").onsubmit = async e => {
      e.preventDefault(); const f = e.target;
      try {
        const r = await post("/api/users", {op: "add", name: f.erAName.value, email: f.erAEmail.value, password: f.erAPw.value});
        const leg = f.erALeg.value; if (leg) await post("/api/users", {op: "alias", id: r.id, aliases: [leg]});
        f.reset(); toast("Added. Share the link and their temporary password."); drawTeam();
      } catch (er) { toast(er.message); }
    };
    drawTeam();
  }
  async function runImport(file, msgEl){
    const t = msgEl || document.getElementById("erImpTxt"), say = m => { if (t) t.textContent = m; };
    let data;
    try { say("Reading the file…"); data = JSON.parse(await file.text()); } catch { say("That file couldn't be read. Pick the elite-recon-import file I sent."); return; }
    if (!data || data.format !== "elite-recon-export" || !Array.isArray(data.docs)) { say("That isn't the import file. Pick elite-recon-import.json."); return; }
    try {
      const docs = data.docs, assets = data.assets || [];
      for (let i = 0; i < docs.length; i += 40) {
        say(`Copying records ${Math.min(i + 40, docs.length)} of ${docs.length}…`);
        await post("/api/admin/import", {docs: docs.slice(i, i + 40), ...(i === 0 && data.linkMe ? {linkMe: data.linkMe} : {})});
      }
      for (let i = 0; i < assets.length; i++) { say(`Copying photos ${i + 1} of ${assets.length}…`); await post("/api/admin/import", {assets: [assets[i]]}); }
      say(`Done ✓ ${docs.length} records and ${assets.length} photos copied. Reloading…`);
      setTimeout(() => location.reload(), 1500);
    } catch (e) { say("Stopped: " + (e.message || "import failed") + ". Tap Import file to try again. Nothing is doubled."); }
  }
  async function drawTeam(){
    const box = document.getElementById("erTeamList"); if (!box) return;
    let us = [], legacy = [];
    try { const b = await call("/api/users"); us = b.users || []; legacy = b.legacy || []; } catch (e) { box.textContent = e.message; return; }
    box.innerHTML = us.map(u => `<div class="row ${u.disabled ? "erOff" : ""}"><div class="who"><b>${esc(u.name)}${u.id === me.id ? " (you)" : ""}</b><span>${esc(u.email)} · ${u.role === "admin" ? "Admin" : "Team"}${u.disabled ? " · turned off" : ""}${u.linked ? " · old history linked" : ""}</span></div>
      ${u.id === me.id ? "" : `<div class="acts"><button type="button" class="secondary" data-er="reset" data-id="${esc(u.id)}">Reset password</button>
      <button type="button" class="secondary" data-er="role" data-id="${esc(u.id)}" data-role="${u.role === "admin" ? "member" : "admin"}">${u.role === "admin" ? "Make team" : "Make admin"}</button>
      <button type="button" class="secondary" data-er="${u.disabled ? "enable" : "disable"}" data-id="${esc(u.id)}">${u.disabled ? "Turn on" : "Turn off"}</button></div>`}</div>`).join("");
    const sel = document.getElementById("erALeg"), wrap = document.getElementById("erALegWrap");
    if (sel) { sel.innerHTML = `<option value="">New person</option>` + legacy.map(l => `<option value="${esc(l.id)}">${esc(l.name || l.id)}</option>`).join(""); wrap.hidden = !legacy.length; }
    box.querySelectorAll("[data-er]").forEach(b => b.onclick = async () => {
      const op = b.dataset.er, id = b.dataset.id, body = {op, id};
      if (op === "reset") { const p = prompt("New temporary password (8+ characters)"); if (!p) return; body.password = p; }
      if (op === "role") body.role = b.dataset.role;
      try { await post("/api/users", body); toast(op === "reset" ? "Password reset. They're signed out everywhere." : "Saved."); drawTeam(); peopleCache = null; } catch (e) { toast(e.message); }
    });
  }
  function toast(t){
    const n = document.createElement("div"); n.textContent = t;
    n.style.cssText = "position:fixed;left:50%;bottom:90px;transform:translateX(-50%);background:#17212e;color:#fff;padding:10px 16px;border-radius:10px;z-index:99998;font:14px -apple-system,sans-serif;max-width:90vw;box-shadow:0 6px 20px rgba(0,0,0,.2)";
    document.body.appendChild(n); setTimeout(() => n.remove(), 3500);
  }
})();
