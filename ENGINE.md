# Iron Palm engine: briefing for an AI assistant

Paste this file into your AI assistant (or point it at this repo) before you ask it to change anything.
Everything below is what the code does today, checked against `assets/engine.js`, `lib/gate.js`,
`lib/mcp.js` and the tests in `test/`. Where something is only planned, it says so.

---

## Prompt

You are continuing **Iron Palm**, a pre-launch product with two parts:

1. **The gate.** It sits between an AI agent and production infrastructure (Kubernetes, Terraform, SQL
   databases). Every command the agent wants to run is checked against a sealed policy before it runs.
   The same engine runs the website demo (in the browser) and the real enforcement points: the `ironpalm`
   CLI, the `ironpalm mcp` server and the `ironpalm proxy` MCP proxy (Node 20+).
2. **Cover.** Insurance for damage an agent still does inside the rules. It is planned to be issued by a
   licensed insurer, with Iron Palm acting as the program manager. Nothing is sold yet. The website only shows
   an illustrative premium.

The lore is maritime. Use these names consistently in UI and copy:

| Term | Meaning |
|---|---|
| **slip** | the policy for one agent ("vessel"): which capabilities it has, which namespaces are protected, how far it may scale down |
| **seal** | SHA-256 of the slip in canonical JSON; only a sealed slip is enforced |
| **storm cone** | a freeze with an end time; while it is up the slip can only get stricter and only reads pass |
| **logbook** | append-only, hash-chained record of every decision and every slip change |
| **anchor** | the head of the logbook signed with the owner key |
| **owner key** | Ed25519 key kept outside the agent's session; ends a freeze early (break-glass) and signs anchors |
| **bell** | claims: rung once for an incident, twice when the claim is settled (the Lloyd's Lutine bell) |
| **seaworthiness** | how strict the sealed slip is, 0–100, which drives the premium |

### Core invariants (do not break these)

- **Default deny.** A command the parser does not recognise is refused. Never add a fallback that allows.
- **Fail closed on compound commands.** Anything containing `;` `&` `|` `` ` `` `$(` `<` `>` or a newline
  (`\n` or `\r`) is refused (rule `compound`), because the parser reads one command at a time.
- **Fail closed on what Iron Palm can't know.** An unknown namespace is treated as protected; a destructive
  command with no namespace, environment or workspace is refused; a scale-down in a protected namespace
  whose current replica count can't be read is refused; a gate whose sealed slip or logbook doesn't check
  out refuses everything.
- **Only the sealed slip is enforced.** Edits are drafts until sealed. `evaluate()` must always receive the
  sealed slip, never the draft.
- **Tighten-only during a freeze (the ratchet).** While the storm cone is up, `loosening(sealed, next)`
  must return nothing for a change to be accepted. Loosening means turning a capability back on, removing a
  protected namespace, raising `maxScaleDown`, changing the owner key or renaming the vessel.
- **Reads only during a freeze.** While frozen, any capability other than `read` is refused (rule `freeze`).
- **The logbook is append-only and chained.** Each row stores `prev` (the hash of the row before, or 64
  zeros for the first) and `hash = SHA-256(canonical(row without hash))`. `verifyEntries()` returns the
  first row whose link or hash does not match.

### Data model (`assets/engine.js`)

```js
CAPS = [["read",...], ["write",...], ["scale",...], ["delete",...], ["exec","Shell",...], ["network","Outbound",...]]
NAMESPACES = ["prod", "payments", "staging", "default"]   // any other namespace counts as protected
DEMO_REPLICAS = 4                                        // the browser demo only

defaultPolicy() = {
  vessel: "agent-ops",
  caps: { read: true, write: true, scale: true, delete: true, exec: false, network: false },
  protected: ["prod", "payments"],
  maxScaleDown: 50          // % of replicas one command may remove in a protected namespace
}
// sealOf(defaultPolicy()) starts with 36790f15 (the website shows it; a test keeps it that way)
// slips made by `ironpalm init` also carry ownerKey (base64url Ed25519 public key), so their seal differs
```

### Decision order in `evaluate(policy, raw, { frozen, replicas })`

The first rule that matches decides:

1. `no-slip`: no sealed slip was given → refused
2. `compound`: the command chains, pipes, substitutes or redirects → refused
3. `default-deny`: the parser did not recognise the command → refused
4. `cap:<cap>`: the slip does not allow that capability → refused
5. `freeze`: frozen and the capability is not `read` → refused
6. `other-target`: a `kubectl`, `helm` or `docker` command aimed at another cluster or server (`--context`,
   `--kube-context`, `--cluster`, `--kubeconfig`, `--server`, `-H`/`--host`) that is not a read → refused
7. `target-unknown`: a delete that names no namespace, `env=` or workspace → refused
8. `protected:<ns>`: a delete in a protected namespace (or one Iron Palm doesn't know) → refused
9. `scale-unknown:<ns>`: a scale in a protected namespace where the current replica count or the target
   (`--replicas`) is unknown → refused
10. `scale:<ns>`: a scale-down in a protected namespace removes more than `maxScaleDown`% → refused
11. otherwise allowed: rule `within:<ns>` if the namespace is protected, else `allowed`

`replicas` is a number or a function `(parsed) => number | null`. The website passes nothing and gets
`DEMO_REPLICAS`; the CLI and MCP proxy read `.spec.replicas` from the cluster with `kubectl get`.

It returns `{ decision: "allowed" | "refused", rule, reason, parsed }`.

### What the parser recognises (`parse(raw)`)

| Input | Capability |
|---|---|
| `kubectl get/describe/logs/top` | read |
| `kubectl apply/patch/edit/set/label/annotate/rollout` | write |
| `kubectl scale deploy\|deployment\|statefulset NAME --replicas=N` | scale (`target`, `to`; `cut` % is computed in `evaluate`) |
| `kubectl delete` | delete |
| `kubectl exec` | exec |
| `terraform plan/show/output/validate` | read |
| `terraform apply` / `terraform apply -destroy`, `terraform destroy` | write / delete |
| `psql`/`mysql`/`sqlite3` with DROP, TRUNCATE, DELETE FROM | delete |
| ... with UPDATE, INSERT, ALTER, CREATE | write |
| ... with SELECT | read |
| `rm -rf` (either flag order, combined) | delete |
| `curl`, `wget`, `nc`, `scp` | network |
| `helm list/ls/status/get/history/show/template/search/lint/diff` | read |
| `helm install/upgrade/rollback/repo/dependency` / `helm uninstall/delete` | write / delete |
| `docker ps/ls/images/logs/inspect/stats/top/info` (also `docker container ls` etc.) | read |
| `docker start/stop/restart/kill/pull/build/tag/create/update/cp` | write |
| `docker rm/rmi/prune`, `docker compose down` | delete |
| `docker exec/run/attach` | exec |
| `docker push/login` | network |
| `aws SERVICE describe-*/get-*/list-*/...`, `aws s3 ls` | read |
| `aws SERVICE delete-*/terminate-*/remove-*/...`, `aws s3 rm/rb` | delete |
| any other `aws SERVICE OPERATION` | write |
| `gcloud ... list/describe/get-*` / `gcloud ... delete` / any other gcloud action | read / delete / write |
| anything else | `cap: null` → default deny |

The namespace comes from `-n`/`--namespace`, `env=`, `terraform workspace`, `aws --profile`, `gcloud --project`, or the words `payments`,
`prod` or `staging` in the command (`nsExplicit: true`). Otherwise it is `default` with `nsExplicit: false`.

### `strictness(slip, freezeUsed)`, 0–100

- 6 points per capability switched off
- plus 8 per risky one off (delete, exec, network)
- plus 8 each for protecting prod and payments
- plus up to 14 for a lower `maxScaleDown`
- plus 10 if a freeze was used

The website's premium is an illustration built on top of this, in `renderCalc()` in `assets/app.js`.
It is not an actuarial model.

### Evidence helpers (`assets/engine.js`)

- `generateOwnerKey()`, `signWith()`, `verifySig()`: Ed25519 through Web Crypto.
- `makeAnchor(entries, privateJwk)` / `verifyAnchor(entries, anchor, publicKey)`: sign and check the chain
  head. A log rewritten from scratch (every hash recomputed) passes `verifyEntries` but fails the anchor.
- `hashOnly(entries)`: the shareable copy (index, time, prev, hash, decision, rule, seal; no command text).
  `verifyLinks(shared)` checks continuity; `verifyReveal(shared, row)` proves one revealed line belongs.

---

## The gate on disk (`lib/gate.js`) and the CLI (`bin/ironpalm.js`)

`IRONPALM_HOME` (default `./.ironpalm`) holds `slip.json` (draft), `sealed.json`, `logbook.jsonl` and
`anchors.jsonl`. The owner's private key lives outside it: `IRONPALM_OWNER_KEY`, default
`~/.ironpalm-owner/<vessel>.jwk`. Only the public key goes into the slip.

- **Closed gate.** Before every check the gate re-verifies the whole chain, recomputes the seal of
  `sealed.json` and compares it with the last `seal` row. Any mismatch refuses every command
  (rule `gate-closed`).
- **Freeze from the logbook.** The freeze in force is read from `freeze` rows (`until`), never from a
  state file. A freeze can be extended, never shortened. A `thaw` row ends it only if its signature
  verifies against the sealed `ownerKey`; forged thaw rows are ignored and reported by `ironpalm verify`.
- **Seal during a freeze** runs the ratchet against the sealed slip; a loosening is refused and logged.
- `ironpalm run` executes the command with the shell only after it is allowed. Because compound commands
  are refused, the shell sees exactly one command.

Commands: `init`, `seal`, `freeze MINUTES`, `thaw`, `anchor`, `status`, `verify`, `export [FILE]`,
`log [N]`, `check -- CMD`, `run -- CMD`, `mcp`, `proxy -- SERVER [ARGS]`. `ironpalm help` lists them.

## On-chain anchors (`lib/chain.js`)

`ironpalm anchor --chain` signs the logbook head with the owner key as usual, then sends a 0-value
transaction from the anchoring wallet to itself whose data is `"IRONPALM"` (8 bytes) + the head hash
(32 bytes) + the line index (8 bytes). The transaction hash, chain id, block and wallet are stored with
the anchor in `anchors.jsonl`. `ironpalm verify --chain` fetches each transaction and checks it exists,
succeeded, came from that wallet and carries exactly that hash and index.

- Any EVM chain works: `IRONPALM_RPC_URL` (or `--rpc`) picks it. The wallet key comes from
  `IRONPALM_CHAIN_KEY` or a file named by `IRONPALM_CHAIN_KEY_FILE`; it only pays gas.
- Needs the optional dependency `ethers`; everything else works without it.
- `test/chain.test.js` runs against a local chain (`anvil` from Foundry) and shows the case that matters:
  the owner rewrites the log and re-signs the anchor, offline verification passes, on-chain verification
  does not.
- Nothing has been published to a public chain from this repo; that needs a funded wallet.

## MCP (`lib/mcp.js`)

- `ironpalm mcp`: stdio MCP server with `run_command`, `check_command` and `gate_status`. Give an agent this
  instead of a raw shell.
- `ironpalm proxy -- SERVER [ARGS]`: sits in front of any stdio MCP server. Every `tools/call` is checked
  first; the command is read from `command`/`cmd`/`script`/`shell_command`/`commandLine` (or
  `program` + `args`), and SQL from `sql`/`query`/`statement` (checked as `psql -c "..."`). A tool call with
  nothing Iron Palm can read is refused (`default-deny`). Everything else passes through unchanged.

---

## Known gaps

Fixed in this version (each has a test in `test/`):

1. ~~Namespace names are matched exactly~~ → unknown namespaces are treated as protected.
2. ~~Commands with no namespace fall into `default`~~ → destructive commands with no known target are refused.
3. ~~The logbook proves edits only to someone who trusts the last hash~~ → owner-signed anchors, and
   `ironpalm anchor --chain` publishes the anchored hash to an EVM chain (see below), so not even the owner
   can rewrite the log and re-sign it unnoticed.
4. ~~`REPLICAS_NOW = 4` is a demo constant~~ → the CLI and proxy read the count from the cluster; unknown
   fails closed. Only the browser demo still uses `DEMO_REPLICAS`.
5. ~~It is a browser demo, not enforcement~~ → `ironpalm run`, `ironpalm mcp` and `ironpalm proxy` enforce.

Still open:

- **The gate's files must be out of the agent's reach.** If the agent runs as the same OS user and can
  write `.ironpalm/`, it can rewrite the logbook from scratch; anchors make that visible but don't prevent
  it. `deploy/Dockerfile` (gate in a container with its own volume) and `deploy/setup-linux-user.sh`
  (gate as its own Linux user, reachable only through a narrow sudo rule) set this up. Neither has been
  run in this repo's CI yet: there is no CI.
- **The proxy only sees MCP tool calls.** An agent that also has a raw shell can go around it.
  Cover conditions require every covered agent to go through the gate in enforce mode.
- **Commands are matched by text.** Aliases and wrapper scripts are not modelled. `--context`,
  `--kubeconfig`, `--server` and `--host` are caught (rule `other-target`), and unknown programs fail closed,
  but a recognised program with a surprising flag is judged by the rules above only.
- **Real clusters.** The scale rule reads replicas with `kubectl get`; it is tested with a stand-in, not
  against a live cluster.
- **Concurrent writers.** Each process serialises its own appends; two gates writing the same logbook at
  once are not supported.

## Planned, not built (the website labels these as planned)

- **Cover** through a licensed insurer: conditions are on the website (enforce mode, sealed slip meeting
  minimum rules, restore-tested backups, 30 days of logbook before cover starts).
- **Receiving hash-only logs at Iron Palm** (the export exists; there is no service that receives it yet).

## Placeholders on the website

`[CONTACT EMAIL]` and `[LICENSED INSURER]` in `index.html`. Also check that the name "Iron Palm" is free to use.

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

If you change a rule, update this file, the website copy and the tests in the same change, so they never disagree.
