// Builds public/index.html from board/elite.html (the same file as the Claude board),
// adds the standalone shim and swaps Claude-specific wording. Run: node build.mjs
import {readFileSync, writeFileSync, mkdirSync} from "node:fs";

let html = readFileSync("board/elite.html", "utf8");

const swaps = [
  ["Team member 1 · identity supplied by Claude platform when wired", "Signed in"],
  ["Open this page in Claude while signed in to see the team's vehicles.", "Sign in to see the team's vehicles."],
  ["signed in through Claude", "signed in"],
  ["Signed in through Claude", "Signed in"],
  ["Not connected. Open this page in Claude while signed in.", "Not connected. Check your internet, then reload."],
  ["Claude AI is turned off for this account. Ask whoever runs your Claude account, or fill it in by hand.", "AI isn't set up on the server yet. Ask the admin, or fill it in by hand."],
  ["Your Claude sign-in expired. Sign in again and reopen the link.", "You were signed out. Sign in again."],
  ["You've hit your Claude usage limit for now. Try again later, or fill it in by hand.", "The AI account is out of credit. Ask the admin to top it up, or fill it in by hand."],
  ["This device can't send photos to AI. Update the Claude app, or open the link at claude.ai.", "This device can't send photos to AI. Try another browser."],
  ["Ready. Claude will ask once to allow it the first time you use AI.", "Ready ✓ Photos and sheets can be read on this device."],
  ["Open this page in Claude to use AI.", "Sign in to use AI."],
];
const missed = [];
for (const [a, b] of swaps) { if (html.includes(a)) html = html.split(a).join(b); else missed.push(a); }

const tag = "\n<script src=\"/shim.js\"></script>\n";
const at = html.indexOf("<script>");
if (at < 0) throw new Error("Couldn't find the board's <script> tag");
html = html.slice(0, at) + tag + html.slice(at);

// app-like on phones: home-screen icon and name
const head = `<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Elite Recon"><meta name="theme-color" content="#151c26"><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon.svg"><link rel="apple-touch-icon" href="/icon-180.png">`;
html = /<head>/i.test(html) ? html.replace(/<head>/i, "<head>" + head) : head + html;
if (!/<meta name="viewport"/i.test(html)) html = html.replace(head, head + `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">`);
if (!/<meta charset/i.test(html)) html = `<meta charset="utf-8">` + html;
if (!/^<!doctype/i.test(html.trimStart())) html = "<!doctype html>\n" + html;

mkdirSync("public", {recursive: true});
writeFileSync("public/index.html", html);
console.log(`Built public/index.html (${(html.length / 1024).toFixed(0)} KB)` + (missed.length ? `\nWording not found (fine if the board changed):\n- ${missed.join("\n- ")}` : ""));
