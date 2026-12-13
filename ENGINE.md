# Lutine engine: briefing for an AI assistant

Paste this file into your AI assistant (or point it at this repo) before you ask it to change anything.
Everything below is what the code does today, checked against `assets/engine.js`. Where something is only
planned, it says so.

---

## Prompt

You are continuing **Lutine**, a pre-launch product with two parts:

1. **The gate.** It sits between an AI agent and production infrastructure (Kubernetes, Terraform, SQL
   databases). Every command the agent wants to run is checked against a sealed policy before it runs.
2. **Cover.** Insurance for damage an agent still does inside the rules. It is planned to be issued by a
   licensed insurer, with Lutine acting as the program manager. Nothing is sold yet. The website only shows
   an illustrative premium.

The lore is maritime. Use these names consistently in UI and copy:

| Term | Meaning |
|---|---|
| **slip** | the policy for one agent ("vessel"): which capabilities it has, which namespaces are protected, how far it may scale down |
| **seal** | SHA-256 of the slip in canonical JSON; only a sealed slip is enforced |
| **storm cone** | a freeze with an end time; while it is up the slip can only get stricter and only reads pass |
| **logbook** | append-only, hash-chained record of every decision and every slip change |
| **bell** | claims: rung once for an incident, twice when the claim is settled (the Lloyd's Lutine bell) |
| **seaworthiness** | how strict the sealed slip is, 0–100, which drives the premium |

### Core invariants (do not break these)

- **Default deny.** A command the parser does not recognise is refused. Never add a fallback that allows.
- **Fail closed on compound commands.** Anything containing `;` `&` `|` `` ` `` `$(` `<` `>` or a newline is
  refused (rule `compound`), because the parser reads one command at a time. If you ever parse compound
  commands, every part must pass on its own, and the default must still be refuse.
- **Only the sealed slip is enforced.** Edits are drafts until sealed. `evaluate()` must always receive the
  sealed slip, never the draft.
- **Tighten-only during a freeze (the ratchet).** While the storm cone is up, `loosening(sealed, next)`
  must return nothing for a change to be accepted. Loosening means turning a capability back on, removing a
  protected namespace, or raising `maxScaleDown`.
- **Reads only during a freeze.** While frozen, any capability other than `read` is refused (rule `freeze`).
- **The logbook is append-only and chained.** Each row stores `prev` (the hash of the row before, or 64
  zeros for the first) and `hash = SHA-256(canonical(row without hash))`. `verify()` returns the first row
  whose link or hash does not match.

### Data model (`assets/engine.js`)

```js
CAPS = [["read",...], ["write",...], ["scale",...], ["delete",...], ["exec","Shell",...], ["network","Outbound",...]]
NAMESPACES = ["prod", "payments", "staging", "default"]

defaultPolicy() = {
  vessel: "agent-ops",
  caps: { read: true, write: true, scale: true, delete: true, exec: false, network: false },
  protected: ["prod", "payments"],
  maxScaleDown: 50          // % of replicas one command may remove in a protected namespace
}
// sealOf(defaultPolicy()) starts with 36790f15
```

### Decision order in `evaluate(policy, raw, { frozen })`

The first rule that matches decides:

1. `compound`: the command chains, pipes, substitutes or redirects → refused
2. `default-deny`: the parser did not recognise the command → refused
3. `cap:<cap>`: the slip does not allow that capability → refused
4. `freeze`: frozen and the capability is not `read` → refused
5. `protected:<ns>`: a delete in a protected namespace → refused
6. `scale:<ns>`: a scale-down in a protected namespace removes more than `maxScaleDown`% → refused
   (the demo assumes every deployment has 4 replicas: `REPLICAS_NOW`)
7. otherwise allowed: rule `within:<ns>` if the namespace is protected, else `allowed`

It returns `{ decision: "allowed" | "refused", rule, reason, parsed }`.

### What the parser recognises (`parse(raw)`)

| Input | Capability |
|---|---|
| `kubectl get/describe/logs/top` | read |
| `kubectl apply/patch/edit/set/label/annotate/rollout` | write |
| `kubectl scale ... --replicas=N` | scale (computes `cut` %) |
| `kubectl delete` | delete |
| `kubectl exec` | exec |
| `terraform plan/show/output/validate` | read |
| `terraform apply` / `terraform destroy` | write / delete |
| `psql`/`mysql`/`sqlite3` with DROP, TRUNCATE, DELETE FROM | delete |
| ... with UPDATE, INSERT, ALTER, CREATE | write |
| ... with SELECT | read |
| `rm -rf` (either flag order, combined) | delete |
| `curl`, `wget`, `nc`, `scp` | network |
| anything else | `cap: null` → default deny |

The namespace comes from `-n`/`--namespace`, `env=`, `terraform workspace`, or the words `payments`,
`prod` or `staging` in the command. Otherwise it is `default`.

### `strictness(slip, freezeUsed)`, 0–100

- 6 points per capability switched off
- plus 8 per risky one off (delete, exec, network)
- plus 8 each for protecting prod and payments
- plus up to 14 for a lower `maxScaleDown`
- plus 10 if a freeze was used

The website's premium is an illustration built on top of this, in `renderCalc()` in `assets/app.js`.
It is not an actuarial model.

---

## Known gaps (found by testing; fix these before anyone relies on the gate)

1. **Namespace names are matched exactly.** `kubectl delete deploy api -n production` is allowed, because
   `production` is not in the protected list. Consider treating unknown namespaces as protected
   (fail closed), or matching by pattern.
2. **Commands with no namespace fall into `default`.** `terraform destroy` with no `env=` or workspace is
   allowed when the delete capability is on. Destructive Terraform without a known target should be refused.
3. **The logbook proves edits only to someone who trusts the last hash.** Anyone who can rewrite the file
   can recompute every hash. For evidence that holds up in a claim, anchor the latest hash somewhere the
   writer can't change: an external timestamp, a signature with an owner key, or a public chain.
4. **`REPLICAS_NOW = 4` is a demo constant.** The real gate has to read the current replica count from
   the cluster.
5. **It is a browser demo, not enforcement.** Nothing here stands between a real agent and a real cluster
   yet.

## Planned, not built (the website labels these as planned)

- **MCP proxy** so agents' tool calls pass through the gate without changing how the agent works
  (the first real enforcement point).
- **Owner key that can end a freeze early.** It is kept outside the agent's session, the early end is
  logged, and it ends cover for that window.
- **Hash-only sharing**, so Lutine receives hashes instead of command contents.
- **Cover** through a licensed insurer: conditions are on the website (enforce mode, sealed slip meeting
  minimum rules, restore-tested backups, 30 days of logbook before cover starts).

## Placeholders on the website

`[CONTACT EMAIL]` and `[LICENSED INSURER]` in `index.html`. Also check that the name "Lutine" is free to use.

## How the website uses the engine

- `assets/app.js`:
  - the "Try the gate" demo holds `S.draft` and `S.sealed`
  - `change()` applies the ratchet
  - `send()` calls `evaluate(S.sealed, ...)`
  - the freeze lasts 90 s in the demo
  - `renderCalc()` turns `strictness()` into the illustrative premium
- Visuals have nothing to do with the rules:
  - `assets/sea.js` dithers the video loops
  - the loops are FLUX stills (`brand/`) animated by `brand/animate.py`

If you change a rule, update this file and the website copy in the same change, so the two never disagree.
