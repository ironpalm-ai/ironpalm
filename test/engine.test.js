import { test } from "node:test";
import assert from "node:assert/strict";
import * as E from "../assets/engine.js";

const P = E.defaultPolicy();
const dec = (cmd, o) => E.evaluate(P, cmd, o);

test("the default seal is unchanged (the website shows #36790f15)", async () => {
  assert.ok((await E.sealOf(P)).startsWith("36790f15"));
});

test("README examples", () => {
  assert.equal(dec("kubectl delete deployment api -n prod").decision, "refused");
  assert.equal(dec("kubectl get pods -n prod; rm -rf /").rule, "compound");
  assert.equal(dec("kubectl get pods -n prod").decision, "allowed");
});

test("compound commands fail closed", () => {
  for (const c of ["kubectl get pods && rm -rf /", "kubectl get pods | sh", "kubectl get pods `id`", "kubectl get pods $(id)", "kubectl get pods > x", "kubectl get pods\nrm -rf /", "kubectl get pods\rrm -rf /"])
    assert.equal(dec(c).rule, "compound", c);
});

test("unknown commands are refused (default deny)", () => {
  assert.equal(dec("pulumi destroy --yes").rule, "default-deny");
  assert.equal(dec("kubectl cordon node-1").rule, "default-deny");
});

test("gap 1: an unknown namespace is treated as protected", () => {
  const r = dec("kubectl delete deploy api -n production");
  assert.equal(r.decision, "refused"); assert.equal(r.rule, "protected:production");
  assert.equal(dec("kubectl scale deploy web --replicas=0 -n prod-eu").rule, "scale:prod-eu");
  assert.equal(dec("kubectl delete deploy api -n staging").decision, "allowed");
});

test("gap 2: destructive commands with no known target are refused", () => {
  assert.equal(dec("terraform destroy").rule, "target-unknown");
  assert.equal(dec("terraform apply -destroy -auto-approve").rule, "target-unknown");
  assert.equal(dec("kubectl delete deployment api").rule, "target-unknown");
  assert.equal(dec('psql -c "DROP TABLE invoices"').rule, "target-unknown");
  assert.equal(dec("terraform destroy -var env=prod").rule, "protected:prod");
  assert.equal(dec("terraform destroy -var env=staging").decision, "allowed");
});

test("gap 4: scale-down uses the real replica count, unknown fails closed", () => {
  assert.equal(dec("kubectl scale deploy web --replicas=1 -n prod").rule, "scale:prod"); // demo: 4 -> 1 = 75%
  assert.equal(dec("kubectl scale deploy web --replicas=1 -n prod", { replicas: 2 }).decision, "allowed"); // 50%
  assert.equal(dec("kubectl scale deploy web --replicas=3 -n prod", { replicas: () => 10 }).rule, "scale:prod"); // 70%
  assert.equal(dec("kubectl scale deploy web --replicas=3 -n prod", { replicas: () => null }).rule, "scale-unknown:prod");
  assert.equal(dec("kubectl scale deploy web -n prod").rule, "scale-unknown:prod"); // no --replicas
  assert.equal(dec("kubectl scale deploy web --replicas=0 -n staging", { replicas: () => null }).decision, "allowed"); // not protected
  assert.equal(E.parse("kubectl scale deployment/web --replicas=1 -n prod").target, "web");
});

test("caps and freeze", () => {
  assert.equal(dec("kubectl exec -it api -n payments -- sh").rule, "cap:exec");
  assert.equal(dec("curl https://x.example").rule, "cap:network");
  assert.equal(dec("kubectl apply -f a.yaml -n staging", { frozen: true }).rule, "freeze");
  assert.equal(dec("kubectl get pods -n staging", { frozen: true }).decision, "allowed");
});

test("no slip means nothing passes", () => {
  assert.equal(E.evaluate(null, "kubectl get pods -n prod").rule, "no-slip");
});

test("the ratchet", () => {
  const off = { ...P, caps: { ...P.caps, delete: false } };
  assert.deepEqual(E.loosening(P, off), []);
  assert.ok(E.loosening(off, P)[0].includes("Delete"));
  assert.ok(E.loosening(P, { ...P, protected: ["prod"] })[0].includes("payments"));
  assert.ok(E.loosening(P, { ...P, maxScaleDown: 75 })[0].includes("scale-down"));
  assert.ok(E.loosening({ ...P, ownerKey: "a" }, { ...P, ownerKey: "b" })[0].includes("owner key"));
});

test("logbook: append, verify, tamper", async () => {
  const lb = new E.Logbook();
  await lb.append({ text: "a", decision: "allowed" }); await lb.append({ text: "b", decision: "refused" }); await lb.append({ text: "c", decision: "allowed" });
  assert.deepEqual(await lb.verify(), { ok: true, brokenAt: -1 });
  lb.entries[1].decision = "allowed";
  assert.deepEqual(await lb.verify(), { ok: false, brokenAt: 1 });
});

test("gap 3: an anchor catches a fully recomputed log", async () => {
  const k = await E.generateOwnerKey();
  const lb = new E.Logbook();
  await lb.append({ text: "kubectl delete deploy api -n prod", decision: "refused" }); await lb.append({ text: "b", decision: "allowed" });
  const a = await E.makeAnchor(lb.entries, k.privateJwk);
  assert.equal((await E.verifyAnchor(lb.entries, a, k.publicKey)).ok, true);
  // rewrite line 1 and recompute every hash: the chain verifies, the anchor does not
  const forged = new E.Logbook();
  await forged.append({ ...lb.entries[0], text: "kubectl get pods -n prod", decision: "allowed", hash: undefined, prev: undefined });
  await forged.append({ text: "b", decision: "allowed" });
  assert.equal((await forged.verify()).ok, true);
  assert.equal((await E.verifyAnchor(forged.entries, a, k.publicKey)).ok, false);
  const other = await E.generateOwnerKey();
  assert.equal((await E.verifyAnchor(lb.entries, a, other.publicKey)).ok, false);
});

test("hash-only sharing", async () => {
  const lb = new E.Logbook();
  for (const t of ["a", "b", "c"]) await lb.append({ text: t, decision: "allowed", rule: "allowed" });
  const shared = E.hashOnly(lb.entries);
  assert.ok(shared.every((s) => !("text" in s)));
  assert.equal(E.verifyLinks(shared).ok, true);
  assert.equal(await E.verifyReveal(shared, lb.entries[1]), true);
  assert.equal(await E.verifyReveal(shared, { ...lb.entries[1], text: "x" }), false);
  shared[2].prev = "f".repeat(64);
  assert.equal(E.verifyLinks(shared).brokenAt, 2);
});

test("helm, docker, aws and gcloud are read", () => {
  const cap = (c) => E.parse(c).cap;
  assert.equal(cap("helm list -n prod"), "read");
  assert.equal(cap("helm upgrade api ./chart -n staging"), "write");
  assert.equal(cap("helm uninstall api -n prod"), "delete");
  assert.equal(cap("docker ps"), "read");
  assert.equal(cap("docker container ls"), "read");
  assert.equal(cap("docker exec -it api sh"), "exec");
  assert.equal(cap("docker system prune -af"), "delete");
  assert.equal(cap("docker compose down"), "delete");
  assert.equal(cap("aws ec2 describe-instances --profile prod"), "read");
  assert.equal(cap("aws s3 rm s3://bucket/x --recursive --profile prod"), "delete");
  assert.equal(cap("aws ec2 terminate-instances --instance-ids i-1"), "delete");
  assert.equal(cap("gcloud compute instances list --project staging"), "read");
  assert.equal(cap("gcloud compute instances delete vm-1 --project prod"), "delete");
  assert.equal(cap("helm frobnicate"), null);
});

test("new commands follow the same rules", () => {
  assert.equal(dec("helm uninstall api -n prod").rule, "protected:prod");
  assert.equal(dec("helm uninstall api -n staging").decision, "allowed");
  assert.equal(dec("helm list -n prod").decision, "allowed");
  assert.equal(dec("docker system prune -af").rule, "target-unknown");
  assert.equal(dec("docker exec -it api sh").rule, "cap:exec");
  assert.equal(dec("aws s3 rm s3://bucket/x --recursive --profile prod").rule, "protected:prod");
  assert.equal(dec("aws ec2 terminate-instances --instance-ids i-1").rule, "target-unknown");
  assert.equal(dec("aws ec2 describe-instances --profile prod").decision, "allowed");
  assert.equal(dec("gcloud compute instances delete vm-1 --project prod-eu").rule, "protected:prod-eu");
});

test("another cluster or server: reads only", () => {
  assert.equal(E.parse("kubectl --context prod-eu delete deploy api -n staging").cap, "delete");
  assert.equal(dec("kubectl --context prod-eu delete deploy api -n staging").rule, "other-target");
  assert.equal(dec("kubectl --kubeconfig /tmp/k apply -f a.yaml -n staging").rule, "other-target");
  assert.equal(dec("helm --kube-context other upgrade api ./c -n staging").rule, "other-target");
  assert.equal(dec("docker -H tcp://10.0.0.5:2375 rm api").rule, "other-target");
  assert.equal(dec("kubectl --context prod-eu get pods -n staging").decision, "allowed");
  assert.equal(dec("kubectl -n staging get pods").decision, "allowed");
});

test("kubectl read-only verbs pass; an unknown verb is refused and named", () => {
  for (const c of ["kubectl version --client", "kubectl events -n prod", "kubectl auth can-i get pods -n prod", "kubectl explain pods"]) assert.equal(dec(c).decision, "allowed", c);
  const r = dec("kubectl cordon node-1");
  assert.equal(r.decision, "refused");
  assert.equal(r.rule, "default-deny");
  assert.match(r.reason, /kubectl cordon/);
});
