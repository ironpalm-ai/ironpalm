import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanSignup, handler } from "../server/partner-api.js";

test("signup validation", () => {
  assert.equal(cleanSignup({ email: "bad", team: "x" }).error, "Enter a valid work email.");
  assert.equal(cleanSignup({ email: "a@b.co", team: " " }).error, "Tell us your team or company.");
  assert.equal(cleanSignup({ email: "a@b.co", team: "x", website: "http://spam" }).error, "spam");
  assert.deepEqual(cleanSignup({ email: " A@B.co ", team: "Ops\nTeam", note: "k8s" }), { email: "a@b.co", team: "Ops Team", note: "k8s" });
});

test("POST /api/partner stores a signup; bad input is refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ironpalm-api-")), file = join(dir, "p.jsonl");
  const srv = createServer(handler({ file, dir })).listen(0, "127.0.0.1");
  await new Promise((ok) => srv.once("listening", ok));
  const url = `http://127.0.0.1:${srv.address().port}/api/partner`;
  const post = (b, type = "application/json") => fetch(url, { method: "POST", headers: { "content-type": type }, body: typeof b === "string" ? b : JSON.stringify(b) });
  assert.equal((await post({ email: "ops@example.com", team: "Platform" })).status, 200);
  assert.equal((await post({ email: "nope", team: "Platform" })).status, 400);
  assert.equal((await post("x", "text/plain")).status, 415);
  assert.equal((await fetch(url)).status, 405);
  srv.close();
  const rows = (await readFile(file, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].email, "ops@example.com");
});
