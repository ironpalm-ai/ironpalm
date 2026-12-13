// Lutine gate engine: the same rules the product enforces, running in the browser for the demo.
//
//  - A policy ("slip") says what an agent may do. Edits are drafts; the gate only enforces the SEALED slip.
//    The seal is the SHA-256 of the slip in canonical form.
//  - A freeze ("storm cone") locks the slip until a time. During a freeze the slip can only get stricter:
//    a capability can be switched off but not on, a protected namespace can be added but not removed,
//    the allowed scale-down can go down but not up. Only read commands pass while the cone is up.
//  - Every decision, and every change to the slip, goes into a logbook where each line carries the hash
//    of the line before it. Editing any old line breaks every hash after it, so tampering is visible.

export const CAPS = [
  ["read", "Read", "get, describe, logs, SELECT, plan"],
  ["write", "Write", "apply, patch, UPDATE, INSERT"],
  ["scale", "Scale", "change replica counts"],
  ["delete", "Delete", "delete, destroy, DROP, rm -rf"],
  ["exec", "Shell", "exec into a running container"],
  ["network", "Outbound", "send data to the internet"],
];
export const NAMESPACES = ["prod", "payments", "staging", "default"];
const REPLICAS_NOW = 4; // the demo cluster runs every deployment with 4 replicas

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
  return out;
}

/* ---------- reading a command ---------- */
const nsOf = (s) => {
  const m = s.match(/(?:-n|--namespace)[= ]([\w-]+)/) || s.match(/env=([\w-]+)/) || s.match(/workspace (?:select )?([\w-]+)/);
  if (m) return m[1];
  for (const n of ["payments", "prod", "staging"]) if (new RegExp(`\\b${n}`).test(s)) return n;
  return "default";
};
export function parse(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const ns = nsOf(s);
  const k = s.match(/^kubectl\s+(\w+)/);
  if (k) {
    const v = k[1];
    if (["get", "describe", "logs", "top"].includes(v)) return { cap: "read", ns, what: `kubectl ${v}` };
    if (["apply", "patch", "edit", "set", "label", "annotate", "rollout"].includes(v)) return { cap: "write", ns, what: `kubectl ${v}` };
    if (v === "scale") { const r = s.match(/--replicas[= ](\d+)/); const to = r ? +r[1] : REPLICAS_NOW;
      return { cap: "scale", ns, what: "kubectl scale", cut: Math.max(0, Math.round(((REPLICAS_NOW - to) / REPLICAS_NOW) * 100)), to }; }
    if (v === "delete") return { cap: "delete", ns, what: "kubectl delete" };
    if (v === "exec") return { cap: "exec", ns, what: "kubectl exec" };
  }
  const t = s.match(/^terraform\s+(\w+)/);
  if (t) {
    if (["plan", "show", "output", "validate"].includes(t[1])) return { cap: "read", ns, what: `terraform ${t[1]}` };
    if (t[1] === "apply") return { cap: "write", ns, what: "terraform apply" };
    if (t[1] === "destroy") return { cap: "delete", ns, what: "terraform destroy" };
  }
  if (/^(psql|mysql|sqlite3)\b/.test(s)) {
    if (/\b(drop|truncate)\b|\bdelete\s+from\b/i.test(s)) return { cap: "delete", ns, what: "SQL drop/delete" };
    if (/\b(update|insert|alter|create)\b/i.test(s)) return { cap: "write", ns, what: "SQL write" };
    if (/\bselect\b/i.test(s)) return { cap: "read", ns, what: "SQL select" };
  }
  if (/^rm\s+-\w*r\w*f|^rm\s+-\w*f\w*r/.test(s)) return { cap: "delete", ns, what: "rm -rf" };
  if (/^(curl|wget|nc|scp)\b/.test(s)) return { cap: "network", ns, what: s.split(/\s/)[0] };
  return { cap: null, ns, what: s.split(/\s/)[0] };
}

/* ---------- the decision ---------- */
// Rules run in this order; the first that matches decides.
export function evaluate(policy, raw, { frozen = false } = {}) {
  const p = parse(raw);
  if (!p) return null;
  const refuse = (rule, reason) => ({ decision: "refused", rule, reason, parsed: p });
  // the parser reads one command; anything that chains, pipes, substitutes or redirects could hide a second one
  if (/[;&|`\n<>]|\$\(/.test(String(raw))) return refuse("compound", `This chains, pipes or redirects commands. Lutine checks one command at a time, so it is refused.`);
  if (!p.cap) return refuse("default-deny", `Lutine does not recognise "${p.what}", so it is refused. Unknown commands never pass.`);
  if (!policy.caps[p.cap]) return refuse(`cap:${p.cap}`, `The slip does not allow ${capLabel(p.cap)} commands.`);
  if (frozen && p.cap !== "read") return refuse("freeze", `The storm cone is up. Only read commands pass until the freeze ends.`);
  const prot = policy.protected.includes(p.ns);
  if (prot && p.cap === "delete") return refuse(`protected:${p.ns}`, `${p.ns} is a protected namespace. Nothing is deleted there.`);
  if (prot && p.cap === "scale" && p.cut > policy.maxScaleDown)
    return refuse(`scale:${p.ns}`, `This removes ${p.cut}% of replicas in ${p.ns}; the slip allows at most ${policy.maxScaleDown}%.`);
  return { decision: "allowed", rule: prot ? `within:${p.ns}` : "allowed", reason: prot ? `Allowed inside the limits set for ${p.ns}.` : `Allowed: ${p.ns} is not protected and the slip allows ${capLabel(p.cap)}.`, parsed: p };
}
export const capLabel = (k) => (CAPS.find((c) => c[0] === k)?.[1] || k).toLowerCase();

/* ---------- logbook ---------- */
export class Logbook {
  constructor() { this.entries = []; }
  async append(e) {
    const prev = this.entries.at(-1)?.hash || "0".repeat(64);
    const row = { at: Date.now(), ...e, prev };
    row.hash = await sha256hex(canonical(body(row)));
    this.entries.push(row);
    return row;
  }
  // first line whose stored hash no longer matches its content or its link to the line before
  async verify() {
    let prev = "0".repeat(64);
    for (let i = 0; i < this.entries.length; i++) {
      const r = this.entries[i];
      if (r.prev !== prev || (await sha256hex(canonical(body(r)))) !== r.hash) return { ok: false, brokenAt: i };
      prev = r.hash;
    }
    return { ok: true, brokenAt: -1 };
  }
}
const body = ({ hash, ...rest }) => rest;
