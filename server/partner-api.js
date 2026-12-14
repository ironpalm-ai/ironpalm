// Design-partner signups for ironpalm.xyz. No dependencies.
//   node server/partner-api.js            listens on 127.0.0.1:8961 (PORT), writes DATA_DIR/partners.jsonl
// nginx proxies /api/ here. Read signups with:  node server/partner-api.js list
import { createServer } from "node:http";
import { appendFile, mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { scryptSync, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

const PORT = Number(process.env.PORT || 8961);
const DATA_DIR = process.env.DATA_DIR || "/var/lib/ironpalm-api";
const FILE = join(DATA_DIR, "partners.jsonl");
const EMAIL = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[a-z]{2,24}$/i;

// ── token contract address (CA), set from /admin ──────────────────────────
// ADMIN_HASH = "scrypt$<salt hex>$<hash hex>", made with:  node server/partner-api.js hash <password>
// The password itself is never stored, and the hash lives only in the server's environment.
export function hashPassword(pw, salt = randomBytes(16).toString("hex")) {
  return ["scrypt", salt, scryptSync(String(pw), salt, 32).toString("hex")].join("$");
}
export function checkPassword(pw, stored) {
  const [kind, salt, hex] = String(stored || "").split("$");
  if (kind !== "scrypt" || !salt || !hex) return false;
  const a = Buffer.from(hex, "hex"), b = scryptSync(String(pw ?? ""), salt, 32);
  return a.length === b.length && timingSafeEqual(a, b);
}
const CHAINS = ["Robinhood Chain", "Ethereum", "Base", "Solana", "BNB Chain", "Arbitrum", "Other"];
export function cleanToken(body) {
  const s = (v, n) => String(v ?? "").replace(/[\u0000-\u001f\u007f<>"'`]/g, "").trim().slice(0, n);
  const ca = s(body?.ca, 64), chain = s(body?.chain, 40), dex = s(body?.dex, 300), buy = s(body?.buy, 300);
  if (!ca) return { ca: null };                                        // empty = hide the CA
  if (!/^0x[0-9a-fA-F]{40}$/.test(ca) && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ca)) return { error: "That is not a valid contract address (0x… 40 hex, or a Solana address)." };
  if (!CHAINS.includes(chain)) return { error: "Pick a chain." };
  for (const u of [dex, buy]) if (u && !/^https:\/\/[^\s]+$/.test(u)) return { error: "Links must start with https://" };
  return { ca, chain, dex: dex || null, buy: buy || null };
}
const fails = new Map(); let globalFails = [];
function loginBlocked(ip) {
  const now = Date.now();
  globalFails = globalFails.filter((t) => now - t < 3600e3);
  const mine = (fails.get(ip) || []).filter((t) => now - t < 900e3); fails.set(ip, mine);
  return mine.length >= 5 || globalFails.length >= 30;                  // 5 wrong per IP / 15 min, 30 wrong overall / hour
}
function loginFailed(ip) { const now = Date.now(); fails.set(ip, [...(fails.get(ip) || []), now]); globalFails.push(now); }

// pure validation, shared with the dev server and the tests
export function cleanSignup(body) {
  const s = (v, n) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
  if (s(body?.website, 200)) return { error: "spam" };          // honeypot field, hidden from people
  const email = s(body?.email, 254).toLowerCase(), team = s(body?.team, 120), note = s(body?.note, 1000);
  if (!EMAIL.test(email)) return { error: "Enter a valid work email." };
  if (!team) return { error: "Tell us your team or company." };
  return { email, team, note };
}

const hits = new Map(); // ip -> timestamps in the last hour
function limited(ip) {
  const now = Date.now(), list = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v.at(-1) > 3600e3) hits.delete(k);
  return list.length > 5;
}

export function handler({ file = FILE, dir = DATA_DIR, adminHash = process.env.ADMIN_HASH } = {}) {
  const tokenFile = join(dir, "token.json");
  return async (req, res) => {
    const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/api/health") return send(200, { ok: true });
    if (req.method === "GET" && url.pathname === "/api/token") {
      const t = JSON.parse(await readFile(tokenFile, "utf8").catch(() => "{}"));
      return send(200, t.ca ? t : { ca: null });
    }
    if (url.pathname === "/api/admin/login" || url.pathname === "/api/admin/token") {
      if (req.method !== "POST") return send(405, { error: "POST only" });
      if (!/^application\/json\b/.test(req.headers["content-type"] || "")) return send(415, { error: "JSON only" });
      const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
      if (loginBlocked(ip)) return send(429, { error: "Too many wrong passwords. Wait 15 minutes." });
      let raw = "";
      for await (const chunk of req) { raw += chunk; if (raw.length > 4096) return send(413, { error: "Too long." }); }
      let body; try { body = JSON.parse(raw); } catch { return send(400, { error: "Bad request." }); }
      if (!adminHash || !checkPassword(body?.password, adminHash)) { loginFailed(ip); return send(401, { error: "Wrong password." }); }
      if (url.pathname === "/api/admin/login") return send(200, { ok: true });
      const t = cleanToken(body);
      if (t.error) return send(400, { error: t.error });
      await mkdir(dir, { recursive: true });
      const rec = t.ca ? { ...t, updatedAt: new Date().toISOString() } : { ca: null, updatedAt: new Date().toISOString() };
      await writeFile(tokenFile + ".tmp", JSON.stringify(rec)); await rename(tokenFile + ".tmp", tokenFile);
      return send(200, rec);
    }
    if (url.pathname !== "/api/partner") return send(404, { error: "not found" });
    if (req.method !== "POST") return send(405, { error: "POST only" });
    if (!/^application\/json\b/.test(req.headers["content-type"] || "")) return send(415, { error: "JSON only" });
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    if (limited(ip)) return send(429, { error: "Too many requests. Try again in an hour." });
    let raw = "";
    for await (const chunk of req) { raw += chunk; if (raw.length > 8192) return send(413, { error: "Too long." }); }
    let body; try { body = JSON.parse(raw); } catch { return send(400, { error: "Bad request." }); }
    const r = cleanSignup(body);
    if (r.error === "spam") return send(200, { ok: true });
    if (r.error) return send(400, { error: r.error });
    await mkdir(dir, { recursive: true });
    await appendFile(file, JSON.stringify({ at: new Date().toISOString(), ...r, ip }) + "\n");
    send(200, { ok: true });
  };
}

const main = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());
if (main && process.argv[2] === "hash") {
  console.log(hashPassword(process.argv[3] ?? ""));
} else if (main && process.argv[2] === "list") {
  const rows = (await readFile(FILE, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  for (const r of rows) console.log(`${r.at}  ${r.email}  ${r.team}${r.note ? `  "${r.note}"` : ""}`);
  console.log(`${rows.length} signup(s)`);
} else if (main) {
  createServer(handler()).listen(PORT, "127.0.0.1", () => console.log(`partner api on 127.0.0.1:${PORT}, writing ${FILE}`));
}
