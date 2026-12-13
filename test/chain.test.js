// On-chain anchors against a local chain (anvil, from Foundry). Skipped when anvil or ethers is missing.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Gate } from "../lib/gate.js";
import { anchorData, readAnchorData, publishAnchor, checkAnchor } from "../lib/chain.js";
import * as E from "../assets/engine.js";

let hasAnvil = true, hasEthers = true;
try { execFileSync("anvil", ["--version"], { stdio: "ignore" }); } catch { hasAnvil = false; }
try { await import("ethers"); } catch { hasEthers = false; }
const skip = !hasAnvil || !hasEthers ? "needs anvil (Foundry) and ethers" : false;

// anvil's first dev account: a publicly known test key that only exists on local dev chains
const DEV_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const PORT = 18545 + Math.floor(Math.random() * 1000), RPC = `http://127.0.0.1:${PORT}`;
let anvil;

before(async () => {
  if (skip) return;
  anvil = spawn("anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) }); if (r.ok) return; } catch {}
    await new Promise((ok) => setTimeout(ok, 100));
  }
  throw new Error("anvil did not start");
});
after(() => anvil?.kill());

test("anchor data round-trips", () => {
  const h = "ab".repeat(32);
  assert.deepEqual(readAnchorData(anchorData(h, 41)), { hash: h, index: 41 });
  assert.equal(readAnchorData("0x1234"), null);
});

test("publish an anchor and check it on chain", { skip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "ironpalm-chain-"));
  const g = new Gate(join(dir, ".ironpalm"), { replicas: () => 4 });
  const { keyPath } = await g.init({ keyPath: join(dir, "owner.jwk") });
  await g.check("kubectl delete deploy api -n prod");
  const a = await g.anchor(keyPath, { onChain: { rpc: RPC, key: DEV_KEY } });
  assert.equal(a.chain.chainId, 31337);
  assert.match(a.chain.tx, /^0x[0-9a-f]{64}$/);

  const v = await g.verify({ onChain: { rpc: RPC } });
  assert.equal(v.chain.ok, true);
  assert.equal(v.anchors[0].ok, true);
  assert.equal(v.anchors[0].chain.ok, true);
  assert.ok(v.anchors[0].chain.at > 0);
});

test("the owner can't quietly swap the log and re-sign: the chain still holds the old hash", { skip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "ironpalm-chain-"));
  const g = new Gate(join(dir, ".ironpalm"), { replicas: () => 4 });
  const { keyPath } = await g.init({ keyPath: join(dir, "owner.jwk") });
  await g.check("kubectl delete deploy api -n prod");
  await g.anchor(keyPath, { onChain: { rpc: RPC, key: DEV_KEY } });

  // rewrite the logbook from scratch (every hash recomputed) and re-sign the anchor with the owner key,
  // keeping the old on-chain reference
  const rows = (await readFile(g.f.log, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const forged = new E.Logbook();
  for (const r of rows) { const { hash, prev, ...rest } = r; await forged.append(rest.decision === "refused" ? { ...rest, text: "kubectl get pods -n prod", decision: "allowed", rule: "within:prod" } : rest); }
  await writeFile(g.f.log, forged.entries.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const old = JSON.parse((await readFile(g.f.anchors, "utf8")).trim());
  const jwk = JSON.parse(await readFile(keyPath, "utf8"));
  const resigned = await E.makeAnchor(forged.entries, jwk);
  await writeFile(g.f.anchors, JSON.stringify({ ...resigned, chain: old.chain }) + "\n");

  const offline = await g.verify();
  assert.equal(offline.anchors[0].ok, true); // without the chain the forgery passes
  const online = await g.verify({ onChain: { rpc: RPC } });
  assert.equal(online.anchors[0].ok, false); // with the chain it doesn't
  assert.match(online.anchors[0].why, /does not match/);
});

test("checkAnchor refuses a wrong chain id and an unknown transaction", { skip }, async () => {
  const r = await publishAnchor({ hash: "cd".repeat(32), index: 0, rpc: RPC, key: DEV_KEY });
  assert.equal((await checkAnchor({ chain: { ...r, chainId: 4663 }, hash: "cd".repeat(32), index: 0, rpc: RPC })).ok, false);
  assert.equal((await checkAnchor({ chain: { ...r, tx: "0x" + "1".repeat(64) }, hash: "cd".repeat(32), index: 0, rpc: RPC })).ok, false);
  assert.equal((await checkAnchor({ chain: r, hash: "cd".repeat(32), index: 0, rpc: RPC })).ok, true);
});
