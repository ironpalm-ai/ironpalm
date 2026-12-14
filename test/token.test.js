import { test } from "node:test";
import assert from "node:assert/strict";
import { hashPassword, checkPassword, cleanToken } from "../server/partner-api.js";

test("admin password: right one passes, wrong one and empty hash fail", () => {
  const h = hashPassword("correct horse");
  assert.ok(h.startsWith("scrypt$"));
  assert.equal(checkPassword("correct horse", h), true);
  assert.equal(checkPassword("wrong", h), false);
  assert.equal(checkPassword("correct horse", ""), false);
  assert.equal(checkPassword(undefined, h), false);
});

test("contract address: EVM and Solana accepted, junk refused, empty hides", () => {
  assert.equal(cleanToken({ ca: "0x" + "ab".repeat(20), chain: "Robinhood Chain" }).ca, "0x" + "ab".repeat(20));
  assert.equal(cleanToken({ ca: "So11111111111111111111111111111111111111112", chain: "Solana" }).chain, "Solana");
  assert.ok(cleanToken({ ca: "0x123", chain: "Base" }).error);
  assert.ok(cleanToken({ ca: "0x" + "ab".repeat(20), chain: "Moon" }).error);
  assert.ok(cleanToken({ ca: "0x" + "ab".repeat(20), chain: "Base", dex: "javascript:alert(1)" }).error);
  assert.equal(cleanToken({ ca: "" }).ca, null);
});
