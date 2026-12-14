// The gate on disk: the same engine as the website, with a sealed slip, a logbook and an owner key that
// live in files, so a real agent's commands can be checked before they run (CLI and MCP proxy).
//
// Layout (IRONPALM_HOME, default ./.ironpalm):
//   slip.json        the draft slip, edit freely; nothing in it is enforced until `ironpalm seal`
//   sealed.json      { slip, seal } of the slip in force
//   logbook.jsonl    one hash-chained row per line, append-only
//   anchors.jsonl    owner-signed anchors of the chain head
// The owner's private key is kept OUTSIDE that folder (IRONPALM_OWNER_KEY, default ~/.ironpalm-owner/<vessel>.jwk),
// so an agent that can reach the gate's files still can't sign a break-glass or an anchor.
//
// Fail closed everywhere: a missing or altered sealed slip, or a broken logbook, refuses every command.

import { readFile, writeFile, appendFile, mkdir, access, rm } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import * as E from "../assets/engine.js";

const exists = (p) => access(p).then(() => true, () => false);
const readJson = async (p) => JSON.parse(await readFile(p, "utf8"));
const readLines = async (p) => (await exists(p)) ? (await readFile(p, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

export const defaultHome = () => resolve(process.env.IRONPALM_HOME || ".ironpalm");
export const defaultKeyPath = (vessel) => process.env.IRONPALM_OWNER_KEY || join(homedir(), ".ironpalm-owner", `${vessel}.jwk`);

// how many replicas run now, read from the cluster; null when it can't be read (the engine then fails closed)
export function kubectlReplicas(p) {
  if (!p.target) return null;
  try {
    const out = execFileSync("kubectl", ["get", p.kind || "deployment", p.target, "-n", p.ns, "-o", "jsonpath={.spec.replicas}"], { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] });
    const n = parseInt(out.trim(), 10);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}

export class Gate {
  constructor(home = defaultHome(), { replicas = kubectlReplicas, now = () => Date.now() } = {}) {
    this.home = home; this.replicas = replicas; this.now = now;
    this.f = { slip: join(home, "slip.json"), sealed: join(home, "sealed.json"), log: join(home, "logbook.jsonl"), anchors: join(home, "anchors.jsonl") };
  }

  /* ---------- setup ---------- */
  async init({ vessel = "agent-ops", keyPath, withKey = true, force = false, forceKey = false } = {}) {
    if (!force && (await exists(this.f.sealed))) throw new Error(`a gate already exists in ${this.home} (use --force to start over)`);
    const slip = { ...E.defaultPolicy(), vessel };
    let key = null;
    if (withKey) {
      key = keyPath || defaultKeyPath(vessel);
      // Never overwrite an owner key: it may belong to another gate, and a lost private key can't be recovered.
      if (!forceKey && (await exists(key))) throw new Error(`an owner key already exists at ${key}. Use --key PATH for a new one, or --force-key to replace it (any gate that used it loses thaw and anchor signing)`);
    }
    await mkdir(this.home, { recursive: true });
    if (withKey) {
      const k = await E.generateOwnerKey();
      await mkdir(dirname(key), { recursive: true });
      await writeFile(key, JSON.stringify(k.privateJwk), { mode: 0o600 });
      slip.ownerKey = k.publicKey;
    }
    await writeFile(this.f.slip, JSON.stringify(slip, null, 2) + "\n");
    await writeFile(this.f.log, ""); await writeFile(this.f.anchors, ""); await rm(this.f.sealed, { force: true });
    await this.seal("owner");
    return { slip, keyPath: key };
  }

  /* ---------- state ---------- */
  async entries() { return readLines(this.f.log); }
  async state() {
    const entries = await this.entries();
    const chain = await E.verifyEntries(entries);
    let sealed = null, problem = null;
    if (!chain.ok) problem = `the logbook is broken at line ${chain.brokenAt + 1}`;
    else if (!(await exists(this.f.sealed))) problem = "no slip has been sealed";
    else {
      const s = await readJson(this.f.sealed);
      const lastSeal = entries.findLast((e) => e.decision === "seal");
      if ((await E.sealOf(s.slip)) !== s.seal) problem = "sealed.json does not match its own seal";
      else if (!lastSeal || lastSeal.seal !== s.seal) problem = "sealed.json is not the slip the logbook last sealed";
      else sealed = s;
    }
    return { entries, chain, sealed, problem, freeze: await this.freezeOf(entries, sealed?.slip) };
  }
  // The freeze in force comes from the logbook, not from a file the agent could edit. A thaw row counts
  // only if its signature checks out against the owner key in the sealed slip.
  async freezeOf(entries, slip) {
    const i = entries.findLastIndex((e) => e.decision === "freeze" && e.until);
    if (i < 0) return { on: false, until: 0 };
    const f = entries[i];
    let thawed = false;
    for (const e of entries.slice(i + 1)) if (e.decision === "thaw" && e.ref === f.hash && slip?.ownerKey
      && (await E.verifySig(slip.ownerKey, { kind: "thaw", ref: e.ref, at: e.signedAt }, e.sig))) thawed = true;
    return { on: !thawed && this.now() < f.until, until: f.until, hash: f.hash, thawed };
  }
  async log(row) { const lb = new E.Logbook(await this.entries()); const r = await lb.append({ ...row, at: this.now() }); await appendFile(this.f.log, JSON.stringify(r) + "\n"); return r; }

  /* ---------- the owner's moves ---------- */
  async seal(actor = "owner") {
    const draft = await readJson(this.f.slip);
    validateSlip(draft);
    const st = await this.state();
    if (st.problem && !/no slip has been sealed/.test(st.problem)) throw new Error(`refusing to seal: ${st.problem}`);
    if (st.freeze.on && st.sealed) {
      const loose = E.loosening(st.sealed.slip, draft);
      if (loose.length) { await this.log({ actor, text: `tried ${loose[0]}`, decision: "refused", rule: "ratchet", seal: st.sealed.seal }); throw new Error(`refused: ${loose.join(", ")}. The storm cone is up, so the slip can only tighten.`); }
    }
    const seal = await E.sealOf(draft);
    if (st.sealed?.seal === seal) return { seal, unchanged: true };
    await writeFile(this.f.sealed, JSON.stringify({ slip: draft, seal }, null, 2) + "\n");
    await this.log({ actor, text: `slip sealed #${seal.slice(0, 8)}`, decision: "seal", seal });
    return { seal };
  }
  async freeze(minutes, actor = "owner") {
    if (!(minutes > 0)) throw new Error("give the freeze a length in minutes");
    const st = await this.state();
    if (st.problem) throw new Error(st.problem);
    const until = Math.max(this.now() + minutes * 60000, st.freeze.on ? st.freeze.until : 0); // a freeze can be extended, never shortened
    const r = await this.log({ actor, text: `storm cone hoisted, freeze until ${new Date(until).toISOString()}`, decision: "freeze", until, seal: st.sealed.seal });
    return { until, hash: r.hash };
  }
  // break-glass: only the owner key can end a freeze early. The step is logged and ends cover for the window.
  async thaw(keyPath) {
    const st = await this.state();
    if (st.problem) throw new Error(st.problem);
    if (!st.freeze.on) throw new Error("no freeze is up");
    const pub = st.sealed.slip.ownerKey;
    if (!pub) throw new Error("this slip has no owner key, so a freeze can only end when its time runs out");
    const jwk = await readJson(keyPath || defaultKeyPath(st.sealed.slip.vessel));
    const payload = { kind: "thaw", ref: st.freeze.hash, at: this.now() };
    const sig = await E.signWith(jwk, payload);
    if (!(await E.verifySig(pub, payload, sig))) throw new Error("that key is not the owner key in the sealed slip");
    await this.log({ actor: "owner", text: "storm cone lowered early with the owner key; cover ends for this window", decision: "thaw", ref: st.freeze.hash, sig, signedAt: payload.at, seal: st.sealed.seal });
    return { ok: true };
  }
  // onChain: { rpc, key } publishes the anchor to an EVM chain as well (lib/chain.js)
  async anchor(keyPath, { onChain = null } = {}) {
    const st = await this.state();
    if (st.problem) throw new Error(st.problem);
    const jwk = await readJson(keyPath || defaultKeyPath(st.sealed.slip.vessel));
    const a = await E.makeAnchor(st.entries, jwk);
    if (!(await E.verifyAnchor(st.entries, a, st.sealed.slip.ownerKey)).ok) throw new Error("that key is not the owner key in the sealed slip");
    if (onChain) {
      const { publishAnchor } = await import("./chain.js");
      a.chain = await publishAnchor({ hash: a.hash, index: a.index, rpc: onChain.rpc, key: onChain.key });
    }
    await appendFile(this.f.anchors, JSON.stringify(a) + "\n");
    return a;
  }

  /* ---------- the agent's commands ---------- */
  async check(command, { actor = "agent", log = true } = {}) {
    const st = await this.state();
    let r;
    if (st.problem) r = { decision: "refused", rule: "gate-closed", reason: `The gate is closed: ${st.problem}. Nothing passes until the owner fixes it.`, parsed: E.parse(command) };
    else {
      r = E.evaluate(st.sealed.slip, command, { frozen: st.freeze.on, replicas: (p) => this.replicas(p) });
      if (!r) r = { decision: "refused", rule: "empty", reason: "Empty command.", parsed: null };
    }
    if (log) await this.log({ actor, text: String(command), decision: r.decision, rule: r.rule, seal: st.sealed?.seal ?? null });
    return r;
  }
  async run(command, { actor = "agent", capture = false, timeoutMs = 10 * 60000 } = {}) {
    const r = await this.check(command, { actor });
    if (r.decision !== "allowed") return { ...r, ran: false };
    // only a single, non-compound command reaches this point (rule compound), so the shell sees one command
    const out = await new Promise((done) => {
      const child = spawn(command, { shell: true, stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", timeout: timeoutMs });
      let stdout = "", stderr = "";
      child.stdout?.on("data", (d) => { stdout += d; if (stdout.length > 200000) stdout = stdout.slice(-200000); });
      child.stderr?.on("data", (d) => { stderr += d; if (stderr.length > 200000) stderr = stderr.slice(-200000); });
      child.on("error", (e) => done({ code: 127, stdout, stderr: stderr + String(e.message) }));
      child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
    });
    return { ...r, ran: true, ...out };
  }

  /* ---------- evidence ---------- */
  // onChain: { rpc } also checks every published anchor against the chain
  async verify({ onChain = null } = {}) {
    const st = await this.state();
    const anchors = await readLines(this.f.anchors);
    const pub = st.sealed?.slip.ownerKey;
    // With a broken chain or a bad sealed.json there is no trusted slip, so no key to check signatures against.
    const noKey = st.problem ? `can't be checked while ${st.problem}` : "no owner key in the sealed slip";
    const checked = [];
    for (const a of anchors) {
      const r = { index: a.index, ...(pub ? await E.verifyAnchor(st.entries, a, pub) : { ok: false, why: noKey }) };
      if (a.chain) {
        r.chain = { ...a.chain };
        if (onChain) {
          const { checkAnchor } = await import("./chain.js");
          try { Object.assign(r.chain, await checkAnchor({ chain: a.chain, hash: a.hash, index: a.index, rpc: onChain.rpc })); }
          catch (e) { Object.assign(r.chain, { ok: false, why: e.message }); }
          if (!r.chain.ok) r.ok = false, r.why = r.why || `on-chain: ${r.chain.why}`;
        }
      }
      checked.push(r);
    }
    // the thaw rows must verify against the owner key too
    const badThaw = [];
    if (pub || !st.problem) for (const [i, e] of st.entries.entries()) if (e.decision === "thaw") {
      const ok = pub && (await E.verifySig(pub, { kind: "thaw", ref: e.ref, at: e.signedAt }, e.sig));
      if (!ok) badThaw.push(i);
    }
    return { lines: st.entries.length, chain: st.chain, anchors: checked, badThaw, problem: st.problem };
  }
  async exportHashes() { return E.hashOnly(await this.entries()); }
}

export function validateSlip(s) {
  if (!s || typeof s !== "object") throw new Error("slip.json is not an object");
  if (typeof s.vessel !== "string" || !s.vessel) throw new Error("slip.vessel must be a name");
  for (const [k] of E.CAPS) if (typeof s.caps?.[k] !== "boolean") throw new Error(`slip.caps.${k} must be true or false`);
  if (!Array.isArray(s.protected) || s.protected.some((n) => typeof n !== "string")) throw new Error("slip.protected must be a list of namespaces");
  if (!(Number.isFinite(s.maxScaleDown) && s.maxScaleDown >= 0 && s.maxScaleDown <= 100)) throw new Error("slip.maxScaleDown must be 0-100");
}
