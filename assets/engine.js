// Iron Palm gate engine: the same rules the product enforces. Plain ES module, no dependencies;
// runs in the browser (the demo) and in Node 20+ (the CLI and the MCP proxy in bin/ and lib/).
//
//  - A policy ("slip") says what an agent may do. Edits are drafts; the gate only enforces the SEALED slip.
//    The seal is the SHA-256 of the slip in canonical form.
//  - A freeze ("storm cone") locks the slip until a time. During a freeze the slip can only get stricter:
//    a capability can be switched off but not on, a protected namespace can be added but not removed,
//    the allowed scale-down can go down but not up. Only read commands pass while the cone is up.
//  - Every decision, and every change to the slip, goes into a logbook where each line carries the hash
//    of the line before it. Editing any old line breaks every hash after it, so tampering is visible.
//    The head of the chain can be signed with an owner key (an anchor), so even someone who rewrites the
//    whole file and recomputes every hash can't produce a log that matches an anchor they didn't sign.

export const CAPS = [
  ["read", "Read", "get, describe, logs, SELECT, plan"],
  ["write", "Write", "apply, patch, UPDATE, INSERT"],
  ["scale", "Scale", "change replica counts"],
  ["delete", "Delete", "delete, destroy, DROP, rm -rf"],
  ["exec", "Shell", "exec into a running container"],
  ["network", "Outbound", "send data to the internet"],
];
// Namespaces Iron Palm knows. Any other namespace is treated as protected (fail closed), so a typo or
// an alias such as "production" can't slip past a slip that protects "prod".
export const NAMESPACES = ["prod", "payments", "staging", "default"];
// The browser demo has no cluster, so it assumes every deployment runs 4 replicas.
// The CLI and the MCP proxy read the real count from the cluster instead (see `replicas` in evaluate).
export const DEMO_REPLICAS = 4;

export const defaultPolicy = () => ({
  vessel: "agent-ops",
  caps: { read: true, write: true, scale: true, delete: true, exec: false, network: false },
  protected: ["prod", "payments"],
  maxScaleDown: 50, // % of replicas a single command may remove in a protected namespace
});

/* ---------- hashing ---------- */
export const canonical = (v) =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`
  : JSON.stringify(v);
export async function sha256hex(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
export const sealOf = (p) => sha256hex(canonical({ ...p, protected: [...p.protected].sort() }));

/* ---------- how strict a slip is, 0-100 (used for the premium estimate) ---------- */
export function strictness(p, freezeUsed = false) {
  const off = CAPS.filter(([k]) => !p.caps[k]).length; // 0..6
  const risky = ["delete", "exec", "network"].filter((k) => !p.caps[k]).length; // 0..3
  let s = off * 6 + risky * 8; // up to 60
  s += Math.min(2, p.protected.filter((n) => n === "prod" || n === "payments").length) * 8; // up to 16
  s += Math.round(((100 - p.maxScaleDown) / 100) * 14); // up to 14
  if (freezeUsed) s += 10;
  return Math.max(0, Math.min(100, s));
}

/* ---------- the ratchet: is `next` looser than `cur` anywhere? ---------- */
export function loosening(cur, next) {
  const out = [];
  for (const [k, label] of CAPS) if (!cur.caps[k] && next.caps[k]) out.push(`switching ${label} back on`);
  for (const n of cur.protected) if (!next.protected.includes(n)) out.push(`removing ${n} from protected`);
  if (next.maxScaleDown > cur.maxScaleDown) out.push(`raising scale-down from ${cur.maxScaleDown}% to ${next.maxScaleDown}%`);
  // the owner key is what can end a freeze early, so swapping it during a freeze would hand that power over
  if ((cur.ownerKey ?? null) !== (next.ownerKey ?? null)) out.push("changing the owner key");
  if (cur.vessel !== next.vessel) out.push("renaming the vessel");
  return out;
}

/* ---------- reading a command ---------- */
// The namespace, and whether the command named one at all. `explicit: false` means Iron Palm had to guess
// "default"; a destructive command with no known target is refused (rule target-unknown).
const nsOf = (s) => {
  const m = s.match(/(?:-n|--namespace)[= ]([\w-]+)/) || s.match(/env=([\w-]+)/) || s.match(/workspace (?:select )?([\w-]+)/)
    || s.match(/--(?:profile|project)[= ]([\w-]+)/); // aws --profile, gcloud --project
  if (m) return { ns: m[1], explicit: true };
  for (const n of ["payments", "prod", "staging"]) if (new RegExp(`\\b${n}`).test(s)) return { ns: n, explicit: true };
  return { ns: "default", explicit: false };
};
// Global flags that take a value, so the verb is found after them: `kubectl --context prod-eu delete ...`.
const VALUE_FLAGS = new Set(["--context", "--cluster", "--kubeconfig", "--server", "-s", "--user", "--token", "-n", "--namespace",
  "--kube-context", "-H", "--host", "--profile", "--region", "--project", "--configuration", "--account", "--output", "-o"]);
const verbs = (s, skip = 1) => {
  const t = s.split(/\s+/), out = [];
  for (let i = skip; i < t.length; i++) {
    if (t[i].startsWith("-")) { if (!t[i].includes("=") && VALUE_FLAGS.has(t[i])) i++; continue; }
    out.push(t[i]);
  }
  return out;
};
// A command aimed at another cluster or API server than the one the gate was set up for.
const OTHER_TARGET = /(?:^|\s)(?:--context|--kube-context|--cluster|--kubeconfig|--server|-s|-H|--host)(?:[= ]|$)/;

export function parse(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const { ns, explicit } = nsOf(s);
  const base = { ns, nsExplicit: explicit, otherTarget: /^(kubectl|helm|docker)\b/.test(s) && OTHER_TARGET.test(s) };
  if (/^kubectl\b/.test(s)) {
    const v = verbs(s)[0] || "";
    if (["get", "describe", "logs", "top", "events", "explain", "version", "api-resources", "api-versions", "cluster-info", "auth"].includes(v)) return { ...base, cap: "read", what: `kubectl ${v}` };
    if (["apply", "patch", "edit", "set", "label", "annotate", "rollout"].includes(v)) return { ...base, cap: "write", what: `kubectl ${v}` };
    if (v === "scale") {
      const r = s.match(/--replicas[= ](\d+)/);
      const d = s.match(/\bscale\s+(?:deploy(?:ment)?s?|statefulsets?|sts)(?:\/|\s+)([\w.-]+)/);
      return { ...base, cap: "scale", what: "kubectl scale", to: r ? +r[1] : null, target: d ? d[1] : null, kind: /statefulsets?|\bsts\b/.test(s) ? "statefulset" : "deployment" };
    }
    if (v === "delete") return { ...base, cap: "delete", what: "kubectl delete" };
    if (v === "exec") return { ...base, cap: "exec", what: "kubectl exec" };
    return { ...base, what: v ? `kubectl ${v}` : "kubectl" }; // known tool, unknown verb: default deny names the verb
  }
  const t = s.match(/^terraform\s+(\w+)/);
  if (t) {
    if (["plan", "show", "output", "validate"].includes(t[1])) return { ...base, cap: "read", what: `terraform ${t[1]}` };
    if (t[1] === "apply") return { ...base, cap: /(^|\s)-destroy\b/.test(s) ? "delete" : "write", what: /(^|\s)-destroy\b/.test(s) ? "terraform apply -destroy" : "terraform apply" };
    if (t[1] === "destroy") return { ...base, cap: "delete", what: "terraform destroy" };
  }
  if (/^(psql|mysql|sqlite3)\b/.test(s)) {
    if (/\b(drop|truncate)\b|\bdelete\s+from\b/i.test(s)) return { ...base, cap: "delete", what: "SQL drop/delete" };
    if (/\b(update|insert|alter|create)\b/i.test(s)) return { ...base, cap: "write", what: "SQL write" };
    if (/\bselect\b/i.test(s)) return { ...base, cap: "read", what: "SQL select" };
  }
  if (/^helm\b/.test(s)) {
    const v = verbs(s)[0] || "";
    if (["list", "ls", "status", "get", "history", "show", "template", "search", "lint", "version", "diff"].includes(v)) return { ...base, cap: "read", what: `helm ${v}` };
    if (["uninstall", "delete", "del", "un"].includes(v)) return { ...base, cap: "delete", what: `helm ${v}` };
    if (["install", "upgrade", "rollback", "repo", "dependency", "dep"].includes(v)) return { ...base, cap: "write", what: `helm ${v}` };
  }
  if (/^docker\b/.test(s)) {
    let [a, b] = verbs(s);
    if (a === "compose") { if (b === "down" || b === "rm") return { ...base, cap: "delete", what: `docker compose ${b}` };
      if (["ps", "logs", "config", "ls", "images", "top"].includes(b)) return { ...base, cap: "read", what: `docker compose ${b}` };
      if (b === "exec" || b === "run") return { ...base, cap: "exec", what: `docker compose ${b}` };
      if (b) return { ...base, cap: "write", what: `docker compose ${b}` }; }
    const group = ["container", "image", "volume", "network", "system", "builder"].includes(a) ? a : null;
    const v = group ? b : a, what = `docker ${group ? `${group} ` : ""}${v}`;
    if (["ps", "ls", "images", "logs", "inspect", "stats", "top", "version", "info", "df", "history", "events"].includes(v)) return { ...base, cap: "read", what };
    if (["rm", "rmi", "prune", "remove"].includes(v)) return { ...base, cap: "delete", what };
    if (["exec", "run", "attach"].includes(v)) return { ...base, cap: "exec", what };
    if (["start", "stop", "restart", "kill", "pull", "build", "tag", "create", "update", "pause", "unpause", "rename", "cp"].includes(v)) return { ...base, cap: "write", what };
    if (v === "push" || v === "login") return { ...base, cap: "network", what };
  }
  if (/^aws\b/.test(s)) {
    const [svc, op = ""] = verbs(s), what = `aws ${svc} ${op}`.trim();
    if (svc === "s3") { if (op === "ls") return { ...base, cap: "read", what }; if (op === "rm" || op === "rb") return { ...base, cap: "delete", what }; if (op) return { ...base, cap: "write", what }; }
    else if (/^(describe|get|list|head|lookup|batch-get|scan|query)\b/.test(op)) return { ...base, cap: "read", what };
    else if (/^(delete|terminate|remove|deregister|destroy|purge|drop)\b/.test(op)) return { ...base, cap: "delete", what };
    else if (op) return { ...base, cap: "write", what };
  }
  if (/^gcloud\b/.test(s)) {
    // gcloud GROUP ... VERB [NAME]: the verb is the first word that is a known action
    const v = verbs(s), READ = /^(list|describe|get-.+|read|show|info|version)$/, DEL = /^(delete|remove|destroy|purge)$/;
    const op = v.find((w) => READ.test(w) || DEL.test(w)) || "", what = `gcloud ${v.join(" ")}`;
    if (READ.test(op)) return { ...base, cap: "read", what };
    if (DEL.test(op)) return { ...base, cap: "delete", what };
    if (v.length >= 2) return { ...base, cap: "write", what };
  }
  if (/^rm\s+-\w*r\w*f|^rm\s+-\w*f\w*r/.test(s)) return { ...base, cap: "delete", what: "rm -rf" };
  if (/^(curl|wget|nc|scp)\b/.test(s)) return { ...base, cap: "network", what: s.split(/\s/)[0] };
  return { ...base, cap: null, what: s.split(/\s/)[0] };
}

/* ---------- the decision ---------- */
// Rules run in this order; the first that matches decides.
//   replicas: the current replica count for a scale command, as a number, or a function (parsed) => number|null.
//             The demo passes nothing and gets DEMO_REPLICAS. null means "unknown", which fails closed.
export function evaluate(policy, raw, { frozen = false, replicas = DEMO_REPLICAS } = {}) {
  const p = parse(raw);
  if (!p) return null;
  const refuse = (rule, reason) => ({ decision: "refused", rule, reason, parsed: p });
  if (!policy || !policy.caps) return refuse("no-slip", "No sealed slip is in force, so nothing passes.");
  // the parser reads one command; anything that chains, pipes, substitutes or redirects could hide a second one
  if (/[;&|`\n\r<>]|\$\(/.test(String(raw))) return refuse("compound", `This chains, pipes or redirects commands. Iron Palm checks one command at a time, so it is refused.`);
  if (!p.cap) return refuse("default-deny", `Iron Palm does not recognise "${p.what}", so it is refused. Unknown commands never pass.`);
  if (!policy.caps[p.cap]) return refuse(`cap:${p.cap}`, `The slip does not allow ${capLabel(p.cap)} commands.`);
  if (frozen && p.cap !== "read") return refuse("freeze", `The storm cone is up. Only read commands pass until the freeze ends.`);
  if (p.otherTarget && p.cap !== "read")
    return refuse("other-target", `This ${p.what} points at another cluster or server (--context, --kubeconfig, --server or --host), which the slip doesn't cover. Only reads pass there.`);
  if (p.cap === "delete" && !p.nsExplicit)
    return refuse("target-unknown", `This ${p.what} names no namespace, environment or workspace, so Iron Palm can't tell what it would destroy. It is refused.`);
  const known = NAMESPACES.includes(p.ns);
  const prot = policy.protected.includes(p.ns) || !known;
  const why = known ? `${p.ns} is a protected namespace` : `${p.ns} is not a namespace Iron Palm knows, so it is treated as protected`;
  if (prot && p.cap === "delete") return refuse(`protected:${p.ns}`, `${why}. Nothing is deleted there.`);
  if (p.cap === "scale") {
    const now = typeof replicas === "function" ? replicas(p) : replicas;
    if (Number.isFinite(now) && now > 0 && p.to != null) p.cut = Math.max(0, Math.round(((now - p.to) / now) * 100));
    else if (Number.isFinite(now) && p.to != null) p.cut = 0;
    p.now = Number.isFinite(now) ? now : null;
    if (prot && (p.cut == null))
      return refuse(`scale-unknown:${p.ns}`, `${why}, and Iron Palm couldn't read how many replicas run now${p.to == null ? " or the target count" : ""}, so it can't check the scale-down limit. It is refused.`);
    if (prot && p.cut > policy.maxScaleDown)
      return refuse(`scale:${p.ns}`, `This removes ${p.cut}% of replicas in ${p.ns}; the slip allows at most ${policy.maxScaleDown}%.`);
  }
  return { decision: "allowed", rule: prot ? `within:${p.ns}` : "allowed", reason: prot ? `Allowed inside the limits set for ${p.ns}.` : `Allowed: ${p.ns} is not protected and the slip allows ${capLabel(p.cap)}.`, parsed: p };
}
export const capLabel = (k) => (CAPS.find((c) => c[0] === k)?.[1] || k).toLowerCase();

/* ---------- logbook ---------- */
const ZERO = "0".repeat(64);
export class Logbook {
  constructor(entries = []) { this.entries = entries; }
  async append(e) {
    const prev = this.entries.at(-1)?.hash || ZERO;
    const row = { at: Date.now(), ...e, prev };
    row.hash = await sha256hex(canonical(body(row)));
    this.entries.push(row);
    return row;
  }
  // first line whose stored hash no longer matches its content or its link to the line before
  async verify() { return verifyEntries(this.entries); }
}
const body = ({ hash, ...rest }) => rest;
export async function verifyEntries(entries) {
  let prev = ZERO;
  for (let i = 0; i < entries.length; i++) {
    const r = entries[i];
    if (r.prev !== prev || (await sha256hex(canonical(body(r)))) !== r.hash) return { ok: false, brokenAt: i };
    prev = r.hash;
  }
  return { ok: true, brokenAt: -1 };
}

/* ---------- hash-only sharing ---------- */
// What Iron Palm (or an insurer) receives instead of the commands: the chain links, the decisions and the
// rules, never the command text. The receiver can check that the links are continuous and match anchors;
// the owner can later reveal a single line, and its hash proves that line is the one in the chain.
export const hashOnly = (entries) => entries.map((e, i) => ({ i, at: e.at, prev: e.prev, hash: e.hash, decision: e.decision, rule: e.rule ?? null, seal: e.seal ?? null }));
export function verifyLinks(shared) {
  let prev = ZERO;
  for (let i = 0; i < shared.length; i++) { if (shared[i].prev !== prev) return { ok: false, brokenAt: i }; prev = shared[i].hash; }
  return { ok: true, brokenAt: -1 };
}
// a revealed line is genuine if its content hashes to the hash the chain already holds at that position
export async function verifyReveal(shared, row) {
  const at = shared.findIndex((s) => s.hash === row.hash);
  return at >= 0 && shared[at].prev === row.prev && (await sha256hex(canonical(body(row)))) === row.hash;
}

/* ---------- owner key: anchors and break-glass ---------- */
// Ed25519 through Web Crypto (browsers, Node 20+). The private key stays with the owner, outside the
// agent's session; the slip carries only the public key (ownerKey, base64url of the raw 32 bytes).
const b64u = (buf) => {
  const bin = String.fromCharCode(...new Uint8Array(buf));
  return (typeof btoa === "function" ? btoa(bin) : Buffer.from(bin, "binary").toString("base64")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64u = (s) => {
  const b = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = typeof atob === "function" ? atob(b) : Buffer.from(b, "base64").toString("binary");
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
export async function generateOwnerKey() {
  const k = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  return { privateJwk: await crypto.subtle.exportKey("jwk", k.privateKey), publicKey: b64u(await crypto.subtle.exportKey("raw", k.publicKey)) };
}
export async function signWith(privateJwk, payload) {
  const key = await crypto.subtle.importKey("jwk", privateJwk, { name: "Ed25519" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(canonical(payload))));
}
export async function verifySig(publicKey, payload, sig) {
  try {
    const key = await crypto.subtle.importKey("raw", unb64u(publicKey), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, unb64u(sig), new TextEncoder().encode(canonical(payload)));
  } catch { return false; }
}
// An anchor pins the chain at one line: whoever holds it can tell a recomputed log from the real one.
export async function makeAnchor(entries, privateJwk) {
  const i = entries.length - 1;
  if (i < 0) throw new Error("the logbook is empty");
  const payload = { kind: "anchor", index: i, hash: entries[i].hash, at: Date.now() };
  return { ...payload, sig: await signWith(privateJwk, payload) };
}
export async function verifyAnchor(entries, anchor, publicKey) {
  const { sig, chain, ...payload } = anchor; // `chain` (where it was published) is added after signing
  if (!(await verifySig(publicKey, payload, sig))) return { ok: false, why: "signature does not match the owner key" };
  if (entries[anchor.index]?.hash !== anchor.hash) return { ok: false, why: `line ${anchor.index + 1} no longer has the hash that was anchored` };
  return { ok: true };
}
