// On-chain anchors: publish the logbook head to an EVM chain, so nobody (the agent, the operator, us)
// can rewrite the logbook later without the published hash giving it away.
//
// The anchor is an ordinary transaction from the anchoring wallet to itself, value 0, whose data is
//   "IRONPALM" (8 bytes) || logbook head hash (32 bytes) || line index (8 bytes, big-endian)
// Anyone with the logbook and the transaction hash can check it with any RPC node or block explorer.
//
// Needs the optional dependency `ethers` (npm install ethers). The core gate works without it.
// Configuration: IRONPALM_RPC_URL, and the wallet key in IRONPALM_CHAIN_KEY or a file named by
// IRONPALM_CHAIN_KEY_FILE. The key only pays gas; keep a small balance in it and nothing else.
import { readFile } from "node:fs/promises";

const MAGIC = "49524f4e50414c4d"; // "IRONPALM"

async function ethersLib() {
  try { return await import("ethers"); }
  catch { throw new Error("on-chain anchors need the ethers package: run `npm install ethers` in the Iron Palm folder"); }
}

export const anchorData = (hash, index) => {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("anchor hash must be 64 hex characters");
  return "0x" + MAGIC + hash + BigInt(index).toString(16).padStart(16, "0");
};
export const readAnchorData = (data) => {
  const d = String(data || "").toLowerCase().replace(/^0x/, "");
  if (d.length !== 16 + 64 + 16 || !d.startsWith(MAGIC)) return null;
  return { hash: d.slice(16, 80), index: Number(BigInt("0x" + d.slice(80))) };
};

export async function chainKey(env = process.env) {
  if (env.IRONPALM_CHAIN_KEY) return env.IRONPALM_CHAIN_KEY.trim();
  if (env.IRONPALM_CHAIN_KEY_FILE) return (await readFile(env.IRONPALM_CHAIN_KEY_FILE, "utf8")).trim();
  throw new Error("set IRONPALM_CHAIN_KEY or IRONPALM_CHAIN_KEY_FILE to the private key of the wallet that pays for anchors");
}
const rpcOf = (rpc) => { const u = rpc || process.env.IRONPALM_RPC_URL; if (!u) throw new Error("set IRONPALM_RPC_URL (or pass --rpc) to the chain's RPC endpoint"); return u; };

// Send the anchor and wait for it to be mined. Returns where to find it.
export async function publishAnchor({ hash, index, rpc, key, confirmations = 1 }) {
  const { JsonRpcProvider, Wallet } = await ethersLib();
  const provider = new JsonRpcProvider(rpcOf(rpc));
  const wallet = new Wallet(key, provider);
  const tx = await wallet.sendTransaction({ to: wallet.address, value: 0n, data: anchorData(hash, index) });
  const rc = await tx.wait(confirmations);
  if (!rc || rc.status !== 1) throw new Error(`anchor transaction ${tx.hash} failed`);
  const { chainId } = await provider.getNetwork();
  return { chainId: Number(chainId), tx: tx.hash, block: rc.blockNumber, from: wallet.address };
}

// Check a published anchor against the chain: the transaction exists, succeeded, came from the
// recorded wallet and carries exactly this hash and line index.
export async function checkAnchor({ chain, hash, index, rpc }) {
  const { JsonRpcProvider } = await ethersLib();
  const provider = new JsonRpcProvider(rpcOf(rpc));
  const { chainId } = await provider.getNetwork();
  if (Number(chainId) !== chain.chainId) return { ok: false, why: `RPC is chain ${chainId}, the anchor was published on chain ${chain.chainId}` };
  const tx = await provider.getTransaction(chain.tx);
  if (!tx) return { ok: false, why: `transaction ${chain.tx} not found on chain ${chain.chainId}` };
  const rc = await provider.getTransactionReceipt(chain.tx);
  if (!rc || rc.status !== 1) return { ok: false, why: "the anchor transaction did not succeed" };
  if (tx.from.toLowerCase() !== chain.from.toLowerCase()) return { ok: false, why: "the anchor transaction came from a different wallet" };
  const d = readAnchorData(tx.data);
  if (!d || d.hash !== hash || d.index !== index) return { ok: false, why: "the published data does not match this anchor" };
  const blk = await provider.getBlock(rc.blockNumber);
  return { ok: true, block: rc.blockNumber, at: blk ? Number(blk.timestamp) * 1000 : null };
}
