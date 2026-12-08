// Copies an export of the Claude board (JSON docs + photos) into the standalone app.
// Usage: node scripts/import.mjs <site url> <admin email> <admin password> [export folder] [old id of the admin]
import {readdirSync, readFileSync, statSync} from "node:fs";
import {join, relative, sep} from "node:path";

const [base, email, password, dir = "export", oldAdminId = "u_plg3vviyzXlgKwUNoU3w7g"] = process.argv.slice(2);
if (!base || !email || !password) { console.log("Usage: node scripts/import.mjs <site url> <admin email> <admin password> [export folder]"); process.exit(1); }

const walk = d => readdirSync(d).flatMap(n => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const files = walk(dir);
const docs = [], blobs = [], names = {};

for (const f of files) {
  const rel = relative(dir, f).split(sep).join("/");
  if (rel.startsWith("_blob/")) { blobs.push(f); continue; }
  if (!rel.endsWith(".json")) continue;
  const path = rel.slice(0, -5), data = JSON.parse(readFileSync(f, "utf8"));
  if (path.startsWith("diag/")) { const id = path.slice(5); if (data.name && data.name !== "You") names[id] = data.name; continue; }
  docs.push({path, data});
}
const ids = new Set(); for (const f of files.filter(f => f.endsWith(".json"))) for (const m of readFileSync(f, "utf8").matchAll(/"(u_[A-Za-z0-9]{22})"/g)) ids.add(m[1]);
for (const f of files.filter(f => f.includes(`${sep}diag${sep}`))) ids.add(f.split(sep).pop().replace(".json", ""));
docs.push({path: "meta/legacyPeople", data: {list: [...ids].map(id => ({id, name: names[id] || (id === oldAdminId ? "Ed" : "Teammate")}))}});

const login = await fetch(base + "/api/login", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({email, password})});
if (!login.ok) { console.log("Sign-in failed:", await login.text()); process.exit(1); }
const cookie = login.headers.get("set-cookie").split(";")[0];
const send = async body => { const r = await fetch(base + "/api/admin/import", {method: "POST", headers: {"content-type": "application/json", cookie}, body: JSON.stringify(body)}); const j = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j)); return j; };

let nd = 0, na = 0;
for (let i = 0; i < docs.length; i += 40) nd += (await send({docs: docs.slice(i, i + 40), ...(i === 0 ? {linkMe: oldAdminId} : {})})).docs;
for (const f of blobs) {
  const id = f.split(sep).pop().replace(/\.[a-z0-9]+$/i, "");
  const type = /\.png$/i.test(f) ? "image/png" : /\.pdf$/i.test(f) ? "application/pdf" : "image/jpeg";
  na += (await send({assets: [{id, type, data: readFileSync(f).toString("base64")}]})).assets;
}
console.log(`Imported ${nd} records and ${na} photos. Your account now carries your old-board history.`);
