import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Gate } from "../lib/gate.js";
import { commandOf } from "../lib/mcp.js";

const fresh = async (opts = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "ironpalm-"));
  let t = Date.now();
  const g = new Gate(join(dir, ".ironpalm"), { replicas: () => 4, now: () => t, ...opts });
  const r = await g.init({ keyPath: join(dir, "owner", "k.jwk") });
  return { g, dir, key: r.keyPath, tick: (ms) => (t += ms) };
};
const editSlip = async (g, f) => { const s = JSON.parse(await readFile(g.f.slip, "utf8")); f(s); await writeFile(g.f.slip, JSON.stringify(s)); };

test("init seals the default slip with an owner key", async () => {
  const { g } = await fresh();
  const st = await g.state();
  assert.equal(st.problem, null);
  assert.ok(st.sealed.slip.ownerKey);
  assert.equal(st.entries[0].decision, "seal");
});

test("check logs every decision", async () => {
  const { g } = await fresh();
  assert.equal((await g.check("kubectl get pods -n prod")).decision, "allowed");
  assert.equal((await g.check("kubectl delete deploy api -n prod")).decision, "refused");
  const e = await g.entries();
  assert.deepEqual(e.slice(-2).map((x) => x.decision), ["allowed", "refused"]);
});

test("only the sealed slip is enforced", async () => {
  const { g } = await fresh();
  await editSlip(g, (s) => { s.caps.exec = true; });
  assert.equal((await g.check("kubectl exec -it a -n staging -- sh")).rule, "cap:exec");
  await g.seal();
  assert.equal((await g.check("kubectl exec -it a -n staging -- sh")).decision, "allowed");
});

test("freeze: reads only, tighten-only, ends on time", async () => {
  const { g, tick } = await fresh();
  await g.freeze(30);
  assert.equal((await g.check("kubectl apply -f a.yaml -n staging")).rule, "freeze");
  assert.equal((await g.check("kubectl get pods -n staging")).decision, "allowed");
  await editSlip(g, (s) => { s.caps.exec = true; });
  await assert.rejects(g.seal(), /only tighten/);
  await editSlip(g, (s) => { s.caps.exec = false; s.caps.delete = false; });
  await g.seal(); // tightening is fine
  tick(31 * 60000);
  assert.equal((await g.check("kubectl apply -f a.yaml -n staging")).decision, "allowed");
});

test("break-glass needs the owner key, and a forged thaw row doesn't count", async () => {
  const { g, key, dir } = await fresh();
  await g.freeze(30);
  const other = new Gate(join(dir, "x"), { replicas: () => 4 });
  const otherKey = (await other.init({ keyPath: join(dir, "other.jwk") })).keyPath;
  await assert.rejects(g.thaw(otherKey), /not the owner key/);
  await g.log({ actor: "agent", text: "fake thaw", decision: "thaw", ref: (await g.state()).freeze.hash, sig: "AAAA", signedAt: 1 });
  assert.equal((await g.state()).freeze.on, true);
  await g.thaw(key);
  assert.equal((await g.state()).freeze.on, false);
  assert.deepEqual((await g.verify()).badThaw.length, 1); // the forged row is reported
});

test("the gate closes when its files are tampered with", async () => {
  const { g } = await fresh();
  await g.check("kubectl get pods -n prod");
  const lines = (await readFile(g.f.log, "utf8")).split("\n").filter(Boolean);
  const row = JSON.parse(lines[0]); row.text = "edited"; lines[0] = JSON.stringify(row);
  await writeFile(g.f.log, lines.join("\n") + "\n");
  assert.equal((await g.check("kubectl get pods -n prod", { log: false })).rule, "gate-closed");
});

test("editing sealed.json by hand closes the gate", async () => {
  const { g } = await fresh();
  const s = JSON.parse(await readFile(g.f.sealed, "utf8")); s.slip.caps.exec = true;
  await writeFile(g.f.sealed, JSON.stringify(s));
  assert.equal((await g.check("kubectl get pods -n prod", { log: false })).rule, "gate-closed");
});

test("anchors and hash-only export", async () => {
  const { g, key } = await fresh();
  await g.check("kubectl get pods -n prod");
  await g.anchor(key);
  const v = await g.verify();
  assert.equal(v.chain.ok, true); assert.equal(v.anchors[0].ok, true);
  const rows = await g.exportHashes();
  assert.ok(rows.length >= 2 && rows.every((r) => !("text" in r)));
});

test("run executes only allowed commands", async () => {
  const { g } = await fresh();
  const r = await g.run("curl https://example.com", { capture: true });
  assert.equal(r.ran, false);
  const ok = await g.run('psql --version -c "SELECT 1" -n staging', { capture: true });
  assert.equal(ok.decision, "allowed"); assert.equal(ok.ran, true);
});

test("commandOf reads shell and SQL tool calls", () => {
  assert.equal(commandOf("shell", { command: "kubectl get pods" }), "kubectl get pods");
  assert.equal(commandOf("exec", { command: ["kubectl", "delete", "pod", "a"] }), "kubectl delete pod a");
  assert.equal(commandOf("query", { sql: "DROP TABLE x" }), 'psql -c "DROP TABLE x"');
  assert.equal(commandOf("read_file", { path: "/etc/passwd" }), null);
  // mcp-server-commands (run_process) sends command_line or argv
  assert.equal(commandOf("run_process", { command_line: "git status", mode: "shell" }), "git status");
  assert.equal(commandOf("run_process", { argv: ["kubectl", "get", "pods"] }), "kubectl get pods");
  // two different commands in one call, or a script on stdin: refuse
  assert.equal(commandOf("run_process", { command_line: "kubectl get pods", argv: ["rm", "-rf", "/"] }), null);
  assert.equal(commandOf("run_process", { command_line: "bash", stdin_text: "rm -rf /" }), null);
  assert.equal(commandOf("run_process", { command_line: "kubectl get pods", argv: ["kubectl", "get", "pods"] }), "kubectl get pods");
});

/* ---------- MCP end to end ---------- */
const bin = fileURLToPath(new URL("../bin/ironpalm.js", import.meta.url));
function mcpSession(args, env) {
  const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let buf = ""; const waiting = new Map();
  child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (!l.trim()) continue; const m = JSON.parse(l); waiting.get(m.id)?.(m); } });
  let id = 0;
  let err = ""; child.stderr.on("data", (d) => { err += d; });
  const call = (method, params) => new Promise((ok, no) => {
    const n = ++id, t = setTimeout(() => no(new Error(`no answer to ${method} within 10s. stderr: ${err}`)), 10000);
    waiting.set(n, (m) => { clearTimeout(t); ok(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
  });
  return { call, close: () => child.kill() };
}

test("ironpalm mcp: tools/list and a refused call", async () => {
  const { g } = await fresh();
  const s = mcpSession(["mcp"], { IRONPALM_HOME: g.home });
  try {
    const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(init.result.serverInfo.name, "ironpalm");
    const list = await s.call("tools/list", {});
    assert.deepEqual(list.result.tools.map((t) => t.name), ["run_command", "check_command", "gate_status"]);
    const r = await s.call("tools/call", { name: "run_command", arguments: { command: "kubectl delete deploy api -n prod" } });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /protected:prod/);
  } finally { s.close(); }
});

test("ironpalm proxy: refuses before the upstream server sees the call", async () => {
  const { g, dir } = await fresh();
  // a stand-in upstream MCP server that answers every tools/call with "ran"
  const up = join(dir, "upstream.mjs");
  await writeFile(up, `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
  const result = m.method === "tools/call" ? { content: [{ type: "text", text: "ran " + m.params.arguments.command }] } : m.method === "tools/list" ? { tools: [{ name: "shell", inputSchema: { type: "object" } }] } : { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "up", version: "1" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n"); });`);
  const s = mcpSession(["proxy", "--", process.execPath, up], { IRONPALM_HOME: g.home });
  try {
    await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal((await s.call("tools/list", {})).result.tools[0].name, "shell");
    const ok = await s.call("tools/call", { name: "shell", arguments: { command: "kubectl get pods -n prod" } });
    assert.equal(ok.result.content[0].text, "ran kubectl get pods -n prod");
    const no = await s.call("tools/call", { name: "shell", arguments: { command: "terraform destroy" } });
    assert.equal(no.result.isError, true); assert.match(no.result.content[0].text, /target-unknown/);
    const unk = await s.call("tools/call", { name: "read_file", arguments: { path: "/etc/shadow" } });
    assert.match(unk.result.content[0].text, /default-deny/);
  } finally { s.close(); }
});

test("init never overwrites an existing owner key unless asked", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ironpalm-key-"));
  const keyPath = join(dir, "owner.jwk");
  await new Gate(join(dir, "a")).init({ keyPath });
  const before = await readFile(keyPath, "utf8");
  await assert.rejects(new Gate(join(dir, "b")).init({ keyPath }), /owner key already exists/);
  assert.equal(await readFile(keyPath, "utf8"), before, "the first gate's key is untouched");
  await new Gate(join(dir, "c")).init({ keyPath, forceKey: true });
  assert.notEqual(await readFile(keyPath, "utf8"), before, "--force-key replaces it");
});
