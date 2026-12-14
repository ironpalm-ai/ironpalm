#!/usr/bin/env node
// ironpalm: the gate from the command line. Run `ironpalm help`.
import { writeFile } from "node:fs/promises";
import { Gate } from "../lib/gate.js";
import { serveGate, proxy } from "../lib/mcp.js";

const HELP = `ironpalm: a tighten-only gate for AI agents that touch production

Owner (keep the owner key away from the agent):
  ironpalm init [--vessel NAME] [--key PATH] [--no-key] [--force] [--force-key]
                                 create .ironpalm/ with the default slip, an owner key, and seal it
                                 (an existing owner key is never overwritten without --force-key)
  ironpalm seal                    seal .ironpalm/slip.json (during a freeze it may only tighten)
  ironpalm freeze DURATION         hoist the storm cone (90, 90m, 2h, 1h30m): only reads pass, the slip can only tighten
  ironpalm thaw [--key PATH]       break-glass: end the freeze early with the owner key (logged; ends cover)
  ironpalm anchor [--key PATH] [--chain [--rpc URL]]
                                 sign the head of the logbook with the owner key; --chain also publishes
                                 it to an EVM chain (IRONPALM_RPC_URL, wallet key in IRONPALM_CHAIN_KEY[_FILE])
  ironpalm status                  slip in force, freeze, logbook health
  ironpalm verify [--chain [--rpc URL]]
                                 recheck the hash chain, the anchors and every break-glass signature;
                                 --chain also checks published anchors against the chain
  ironpalm export [FILE]           hash-only copy of the logbook (no command text) for sharing
  ironpalm log [N]                 the last N logbook lines (default 20)

Agent side:
  ironpalm check -- COMMAND        would the gate allow it? (logged, nothing runs; exit 0 allowed, 2 refused)
  ironpalm run -- COMMAND          check, then run it only if allowed (exit 2 when refused)
  ironpalm mcp                     MCP server (stdio) with run_command / check_command / gate_status
  ironpalm proxy -- SERVER [ARGS]  put the gate in front of an existing MCP server

Environment: IRONPALM_HOME (default ./.ironpalm), IRONPALM_OWNER_KEY (default ~/.ironpalm-owner/<vessel>.jwk)`;

const argv = process.argv.slice(2);
const cmd = argv.shift();
const opt = (name) => { const i = argv.indexOf(name); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const flag = (name) => { const i = argv.indexOf(name); if (i < 0) return false; argv.splice(i, 1); return true; };
const rest = () => { const i = argv.indexOf("--"); return (i >= 0 ? argv.slice(i + 1) : argv).join(" "); };
const gate = new Gate();
const when = (t) => new Date(t).toLocaleString();
const say = (s) => process.stdout.write(s + "\n");
// "90", "90m", "2h" or "1h30m" -> minutes (NaN when it can't be read, which freeze() refuses)
const minutesOf = (s) => {
  const t = String(s ?? "").trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  const m = t.match(/^(?:(\d+)h)?(?:(\d+)m)?$/);
  return m && (m[1] || m[2]) ? Number(m[1] || 0) * 60 + Number(m[2] || 0) : NaN;
};

try {
  switch (cmd) {
    case "init": {
      const vessel = opt("--vessel") || "agent-ops", key = opt("--key"), noKey = flag("--no-key"), forceKey = flag("--force-key"), force = flag("--force");
      const r = await gate.init({ vessel, keyPath: key, withKey: !noKey, force, forceKey });
      say(`Gate created in ${gate.home} for vessel "${vessel}".`);
      say(r.keyPath ? `Owner key: ${r.keyPath}\n  Keep it where the agent can't read it. It ends freezes early and signs anchors.` : "No owner key: freezes end only when their time runs out.");
      say(`Edit ${gate.f.slip}, then run \`ironpalm seal\`.`);
      break;
    }
    case "seal": { const r = await gate.seal(); say(r.unchanged ? `Nothing changed; seal #${r.seal.slice(0, 8)} stays in force.` : `Sealed #${r.seal.slice(0, 8)}. This slip is now enforced.`); break; }
    case "freeze": { const r = await gate.freeze(minutesOf(argv[0])); say(`Storm cone up until ${when(r.until)}. Only reads pass and the slip can only tighten.`); break; }
    case "thaw": { await gate.thaw(opt("--key")); say("Freeze ended early with the owner key. It is in the logbook, and cover ends for this window."); break; }
    case "anchor": {
      const key = opt("--key"), rpc = opt("--rpc"), onChain = flag("--chain");
      let chain = null;
      if (onChain) { const { chainKey } = await import("../lib/chain.js"); chain = { rpc, key: await chainKey() }; }
      const a = await gate.anchor(key, { onChain: chain });
      say(`Anchored line ${a.index + 1} #${a.hash.slice(0, 8)}.`);
      say(a.chain ? `Published on chain ${a.chain.chainId}, block ${a.chain.block}: ${a.chain.tx}` : "Keep anchors.jsonl somewhere the agent can't write, or publish it with `ironpalm anchor --chain`.");
      break;
    }
    case "status": {
      const st = await gate.state();
      if (st.problem) { say(`GATE CLOSED: ${st.problem}. Every command is refused.`); process.exitCode = 1; break; }
      const s = st.sealed.slip;
      say(`vessel   ${s.vessel}\nseal     #${st.sealed.seal.slice(0, 8)}`);
      say(`caps     ${Object.entries(s.caps).map(([k, v]) => `${k} ${v ? "on" : "off"}`).join(", ")}`);
      say(`protect  ${s.protected.join(", ")} (and any namespace Iron Palm doesn't know)`);
      say(`scale    at most ${s.maxScaleDown}% at once in a protected namespace`);
      say(`freeze   ${st.freeze.on ? `UP until ${when(st.freeze.until)}` : "none"}`);
      say(`owner    ${s.ownerKey ? "key set" : "no key"}\nlogbook  ${st.entries.length} lines, chain verified`);
      break;
    }
    case "verify": {
      const rpc = opt("--rpc"), v = await gate.verify({ onChain: flag("--chain") ? { rpc } : null });
      say(v.chain.ok ? `Chain: all ${v.lines} lines check out.` : `Chain: BROKEN at line ${v.chain.brokenAt + 1}.`);
      for (const a of v.anchors) say(`Anchor at line ${a.index + 1}: ${a.ok ? "ok" : `FAILED, ${a.why}`}${a.chain ? (a.chain.ok === true ? `, on chain ${a.chain.chainId} block ${a.chain.block}${a.chain.at ? ` (${new Date(a.chain.at).toISOString()})` : ""}` : a.chain.ok === false ? "" : `, published on chain ${a.chain.chainId} (add --chain to check it)`) : ""}`);
      if (!v.anchors.length) say("No anchors yet. Without one, someone who rewrites the whole file could recompute every hash (run `ironpalm anchor`).");
      if (v.badThaw.length) say(`Break-glass rows with a bad signature: ${v.badThaw.map((i) => i + 1).join(", ")}`);
      if (!v.chain.ok || v.anchors.some((a) => !a.ok) || v.badThaw.length) process.exitCode = 1;
      break;
    }
    case "export": {
      const rows = await gate.exportHashes(), out = JSON.stringify(rows, null, 2) + "\n";
      if (argv[0]) { await writeFile(argv[0], out); say(`Wrote ${rows.length} hash-only lines to ${argv[0]}. No command text is in it.`); } else process.stdout.write(out);
      break;
    }
    case "log": {
      const n = Number(argv[0]) || 20, rows = (await gate.entries()).slice(-n);
      for (const e of rows) say(`${new Date(e.at).toISOString().slice(0, 19)}  ${e.decision.padEnd(8)} ${String(e.rule ?? "").padEnd(18)} ${e.actor.padEnd(12)} ${e.text}  #${e.hash.slice(0, 8)}`);
      break;
    }
    case "check": case "run": {
      const command = rest();
      if (!command) throw new Error(`usage: ironpalm ${cmd} -- COMMAND`);
      if (cmd === "check") { const r = await gate.check(command, { actor: process.env.IRONPALM_ACTOR || "agent" }); say(`${r.decision.toUpperCase()} (${r.rule}): ${r.reason}`); process.exitCode = r.decision === "allowed" ? 0 : 2; break; }
      const r = await gate.run(command, { actor: process.env.IRONPALM_ACTOR || "agent" });
      if (!r.ran) { process.stderr.write(`ironpalm: REFUSED (${r.rule}): ${r.reason}\n`); process.exitCode = 2; } else process.exitCode = r.code;
      break;
    }
    case "mcp": { serveGate(gate); break; }
    case "proxy": {
      const i = argv.indexOf("--"), up = i >= 0 ? argv.slice(i + 1) : argv;
      if (!up.length) throw new Error("usage: ironpalm proxy -- SERVER [ARGS]");
      proxy(gate, up[0], up.slice(1));
      break;
    }
    case undefined: case "help": case "-h": case "--help": say(HELP); break;
    default: throw new Error(`unknown command "${cmd}". Run \`ironpalm help\`.`);
  }
} catch (e) {
  process.stderr.write(`ironpalm: ${e.message}\n`);
  process.exitCode = 1;
}
