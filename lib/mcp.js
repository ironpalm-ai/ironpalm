// MCP over stdio (newline-delimited JSON-RPC 2.0), with no dependencies.
//
//  serveGate(gate)          `ironpalm mcp`: an MCP server whose tools run shell commands through the gate.
//                           Point an agent at it instead of giving it a raw shell.
//  proxy(gate, cmd, args)   `ironpalm proxy -- <server> [args]`: sits between an agent and an existing MCP
//                           server. Every tools/call is checked by the gate before the server sees it;
//                           everything else passes through unchanged, so the agent works the same way.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export const PROTOCOL = "2025-06-18";
const VERSION = "0.1.0";

const send = (out, msg) => out.write(JSON.stringify(msg) + "\n");
const textResult = (text, isError = false) => ({ content: [{ type: "text", text }], isError });
const verdict = (r) => `${r.decision === "allowed" ? "Allowed" : "Refused"} by Iron Palm (rule ${r.rule}): ${r.reason}`;

/* ---------- which command does a tool call carry? ---------- */
// A tool call is checked by the command it would run. Shell-like tools carry it in command/cmd/script;
// SQL tools carry a query, which is checked as `psql -c "<query>"`. A call with nothing Iron Palm can read
// is refused (default deny), so an unfamiliar tool never passes silently.
// Fails closed (returns null) when a call carries two different commands, e.g. a harmless command_line
// next to an argv the server would run instead, or input on stdin that the command could execute.
const CMD_KEYS = ["command", "cmd", "script", "shell_command", "commandLine", "command_line", "cmdline", "argv"];
const STDIN_KEYS = ["stdin", "stdin_text", "stdinText", "input"];
export function commandOf(name, args = {}) {
  const pick = (v) => (Array.isArray(v) ? (v.length ? v.map(String).join(" ") : null) : typeof v === "string" && v.trim() ? v : null);
  if (STDIN_KEYS.some((k) => pick(args[k]))) return null;
  const found = new Set();
  for (const k of CMD_KEYS) { const v = pick(args[k]); if (v) found.add(v.trim().replace(/\s+/g, " ")); }
  if (Array.isArray(args.args) && typeof args.program === "string") found.add([args.program, ...args.args].join(" ").trim().replace(/\s+/g, " "));
  if (found.size > 1) return null;
  if (found.size === 1) return [...found][0];
  for (const k of ["sql", "query", "statement"]) { const v = pick(args[k]); if (v) return `psql -c "${v.replace(/"/g, '\\"')}"`; }
  return null;
}

/* ---------- ironpalm mcp ---------- */
const TOOLS = [
  { name: "run_command", title: "Run a command through the Iron Palm gate",
    description: "Runs one shell command (kubectl, terraform, psql/mysql/sqlite3, rm, curl...) after the Iron Palm gate checks it against the sealed slip. Refused commands do not run. Compound commands (; && | > $( ) are always refused: send one command per call.",
    inputSchema: { type: "object", properties: { command: { type: "string", description: "One command, no pipes or chaining" } }, required: ["command"] } },
  { name: "check_command", title: "Ask the gate without running",
    description: "Returns whether the Iron Palm gate would allow a command, and which rule decides. Nothing runs; the question is still written to the logbook.",
    inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "gate_status", title: "Slip and freeze in force",
    description: "Shows the sealed slip in force, whether the storm cone (freeze) is up, and whether the logbook chain verifies.",
    inputSchema: { type: "object", properties: {} } },
];

export function serveGate(gate, { input = process.stdin, output = process.stdout, actor = "mcp-agent" } = {}) {
  const rl = createInterface({ input });
  let queue = Promise.resolve(); // one call at a time, so logbook appends never interleave
  rl.on("line", (line) => { queue = queue.then(() => handle(line)).catch(() => {}); });
  async function handle(line) {
    let m; try { m = JSON.parse(line); } catch { return send(output, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
    if (m.id === undefined) return; // notifications need no answer
    const reply = (result) => send(output, { jsonrpc: "2.0", id: m.id, result });
    const fail = (code, message) => send(output, { jsonrpc: "2.0", id: m.id, error: { code, message } });
    switch (m.method) {
      case "initialize": return reply({ protocolVersion: m.params?.protocolVersion || PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "ironpalm", version: VERSION },
        instructions: "Every command goes through the Iron Palm gate. Send one command per call; refused commands do not run, and every call is written to a hash-chained logbook." });
      case "ping": return reply({});
      case "tools/list": return reply({ tools: TOOLS });
      case "tools/call": {
        const { name, arguments: a = {} } = m.params || {};
        try {
          if (name === "gate_status") {
            const st = await gate.state();
            return reply(textResult(st.problem ? `Gate closed: ${st.problem}` : JSON.stringify({ vessel: st.sealed.slip.vessel, seal: st.sealed.seal, slip: st.sealed.slip, freeze: st.freeze.on ? { until: new Date(st.freeze.until).toISOString() } : null, logbookLines: st.entries.length, chain: "verified" }, null, 2)));
          }
          if (typeof a.command !== "string" || !a.command.trim()) return reply(textResult("Give one command in `command`.", true));
          if (name === "check_command") { const r = await gate.check(a.command, { actor }); return reply(textResult(verdict(r), r.decision !== "allowed")); }
          if (name === "run_command") {
            const r = await gate.run(a.command, { actor, capture: true });
            if (!r.ran) return reply(textResult(verdict(r), true));
            const body = [`exit code ${r.code}`, r.stdout && `--- stdout ---\n${r.stdout}`, r.stderr && `--- stderr ---\n${r.stderr}`].filter(Boolean).join("\n");
            return reply(textResult(body, r.code !== 0));
          }
          return fail(-32602, `Unknown tool: ${name}`);
        } catch (e) { return reply(textResult(`Iron Palm error, nothing ran: ${e.message}`, true)); }
      }
      default: return fail(-32601, `Method not found: ${m.method}`);
    }
  }
  return rl;
}

/* ---------- ironpalm proxy -- <upstream server> ---------- */
// On Windows, servers are often .cmd shims (npx, uvx) that need cmd.exe; paths often contain spaces.
// Run .exe files directly, and everything else through cmd.exe with each argument quoted.
function spawnUpstream(cmd, args) {
  const stdio = ["pipe", "pipe", "inherit"];
  if (process.platform !== "win32" || /\.(exe|com)$/i.test(cmd)) return spawn(cmd, args, { stdio });
  const q = (s) => (/[\s"&|<>^()]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : s);
  return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${[cmd, ...args].map(q).join(" ")}"`], { stdio, windowsVerbatimArguments: true });
}
export function proxy(gate, cmd, args = [], { input = process.stdin, output = process.stdout, log = (s) => process.stderr.write(s + "\n") } = {}) {
  const up = spawnUpstream(cmd, args);
  up.on("error", (e) => { log(`ironpalm proxy: could not start ${cmd}: ${e.message}`); process.exitCode = 1; });
  up.on("exit", (code) => { process.exitCode = code ?? 1; rlIn.close(); });
  createInterface({ input: up.stdout }).on("line", (l) => output.write(l + "\n"));
  const rlIn = createInterface({ input });
  let queue = Promise.resolve();
  rlIn.on("line", (line) => { queue = queue.then(() => route(line)).catch((e) => log(`ironpalm proxy: ${e.message}`)); });
  rlIn.on("close", () => up.stdin.end());
  async function route(line) {
    let m; try { m = JSON.parse(line); } catch { return up.stdin.write(line + "\n"); }
    if (m.method !== "tools/call") return up.stdin.write(line + "\n");
    const name = m.params?.name ?? "?", a = m.params?.arguments ?? {};
    const command = commandOf(name, a);
    const actor = `mcp:${name}`;
    if (!command) {
      await gate.log({ actor, text: `tool call ${name} with no command Iron Palm can read`, decision: "refused", rule: "default-deny", seal: (await gate.state()).sealed?.seal ?? null });
      return send(output, { jsonrpc: "2.0", id: m.id, result: textResult(`Refused by Iron Palm (rule default-deny): the tool "${name}" carries no command Iron Palm can read, so it is refused.`, true) });
    }
    const r = await gate.check(command, { actor });
    if (r.decision !== "allowed") return send(output, { jsonrpc: "2.0", id: m.id, result: textResult(verdict(r), true) });
    up.stdin.write(line + "\n");
  }
  return up;
}
