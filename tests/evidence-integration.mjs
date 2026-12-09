import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const serverModules = new Set(["evidence.ts", "evidence-files.ts", "evidence-processing.ts"].map(
  name => new URL("../src/lib/server/" + name, import.meta.url).href,
));
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only" && serverModules.has(context.parentURL)) {
      return { url: "data:text/javascript,export%20{}", shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { evidencePool, evidenceService, evidenceMaintenance } = await import("../src/lib/server/evidence.ts");
const { createFileEvidenceStore, decryptEvidence, encryptEvidence } = await import("../src/lib/server/evidence-files.ts");
const { createEvidenceProcessor, evidenceFormat } = await import("../src/lib/server/evidence-processing.ts");
hook.deregister();
export { createEvidenceProcessor, evidenceFormat, encryptEvidence, decryptEvidence };

export const syntheticPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRDsAAAAASUVORK5CYII=", "base64",
);

export async function checkEvidenceStorage(admin, source, password) {
  const directory = await mkdtemp(join(tmpdir(), "renttruth-evidence-test-"));
  const pools = [];
  async function connect(role) {
    await admin.query(`CREATE ROLE ${role}_test LOGIN PASSWORD '${password}'; GRANT ${role} TO ${role}_test`);
    const url = new URL(source.href);
    url.username = role + "_test";
    url.password = password;
    const pool = evidencePool(url.href);
    pools.push(pool);
    return pool;
  }
  try {
    const runtime = await connect("renttruth_evidence_runtime");
    const worker = await connect("renttruth_evidence_maintenance");
    const store = await createFileEvidenceStore(directory);
    const keys = { active: "initial", keys: new Map([["initial", randomBytes(32)]]) };
    const freshKeys = { active: "next", keys: new Map([...keys.keys, ["next", randomBytes(32)]]) };
    const sanitize = async contents => ({ mediaType: "image/png", contents });
    const service = evidenceService(runtime, store, keys, sanitize);
    const maintenance = evidenceMaintenance(worker, store);
    // Earlier browser cases already removed their disposable store when the test closed.
    await maintenance.run();
    const building = randomUUID();
    await admin.query("INSERT INTO public.buildings(id,source_name,retrieved_at) VALUES ($1,'synthetic',now())", [building]);

    async function actor(role = "user") {
      const id = randomUUID();
      await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified","twoFactorEnabled")
        VALUES ($1,'',$1 || '@example.test',true,$2)`, [id, role !== "user"]);
      if (role !== "user") await admin.query("UPDATE rt_access.principals SET role=$2 WHERE user_id=$1", [id, role]);
      await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
        VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [id]);
      if (role !== "user") await admin.query("INSERT INTO rt_access.session_assurance(session_id,method) VALUES ($1,'totp')", [id]);
      return id;
    }

    async function openCase(author) {
      return (await admin.query(`WITH claim AS (
          INSERT INTO rt_residency.claims(account_id,building_id) VALUES ($1,$2) RETURNING id
        ) INSERT INTO rt_residency.cases(claim_id,kind) SELECT id,'initial' FROM claim RETURNING id,claim_id`,
      [author, building])).rows[0];
    }

    const owner = await actor();
    const checker = await actor("moderator");
    const moderator = await actor("moderator");
    const administrator = await actor("admin");
    const other = await actor();
    const first = await openCase(owner);
    await admin.query("INSERT INTO rt_access.residency_assignments(case_id,user_id) VALUES ($1,$2)", [first.id, checker]);
    await assert.rejects(runtime.query("SELECT * FROM rt_evidence.documents"), { code: "42501" });
    await assert.rejects(worker.query("SELECT * FROM rt_evidence.read_document($1,$2)", [checker, randomUUID()]), { code: "42501" });
    await assert.rejects(service.upload(other, first.id, syntheticPng), { code: "42501" });
    await assert.rejects(service.upload(owner, first.id, Buffer.alloc(10_000_001)), /size/);
    await assert.rejects(service.upload(owner, first.id, Buffer.from("Unsupported synthetic format")), /format/);
    const blocked = evidenceService(runtime, store, keys, async () => { throw new Error("Synthetic scanner refusal"); });
    await assert.rejects(blocked.upload(owner, first.id, syntheticPng), /upload unavailable/);
    const pause = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const pending = evidenceService(runtime, store, keys, async raw => {
      entered.resolve();
      await pause.promise;
      return sanitize(raw);
    }).upload(owner, first.id, syntheticPng);
    const settled = Promise.allSettled([pending]);
    try {
      await entered.promise;
      const document = (await admin.query("SELECT id FROM rt_evidence.documents WHERE case_id=$1", [first.id])).rows[0].id;
      assert.equal(await service.download(checker, document), null);
    } finally {
      pause.resolve();
      await settled;
    }
    const id = await pending;
    assert.equal(await service.download(checker, id), null);
    const { rows: queued } = await admin.query("SELECT id FROM rt_evidence.deletion_queue");
    assert.equal(queued.length, 1);
    assert.equal((await store.read(id)).includes(syntheticPng), false);
    const uploads = await Promise.allSettled(Array.from({ length: 4 }, () => service.upload(owner, first.id, syntheticPng)));
    assert.equal(uploads.filter(result => result.status === "fulfilled").length, 2);
    assert.equal(uploads.filter(result => result.status === "rejected").length, 2);
    await assert.rejects(service.submit(other, first.id), { code: "42501" });
    await service.submit(owner, first.id);
    await assert.rejects(service.upload(owner, first.id, syntheticPng), { code: "42501" });
    assert.equal(await service.download(moderator, id), null);
    assert.equal(await service.download(administrator, id), null);
    assert.equal(await service.download(owner, id), null);
    const response = await service.download(checker, id);
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.match(response.headers.get("content-disposition"), /^attachment/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), syntheticPng);
    assert.equal((await admin.query("SELECT actor_id FROM rt_evidence.access_log WHERE document_id=$1", [id])).rows[0].actor_id, checker);
    await admin.query("DELETE FROM rt_access.residency_assignments WHERE case_id=$1 AND user_id=$2", [first.id, checker]);
    assert.equal(await service.download(checker, id), null);

    assert.equal((await maintenance.rotate(freshKeys)).rotated, 3);
    assert.equal(decryptEvidence(id, await store.read(id), freshKeys).keyId, "next");
    await admin.query("UPDATE rt_residency.cases SET closed_at=clock_timestamp() WHERE id=$1", [first.id]);
    const { rows: [initialDeadline] } = await admin.query("SELECT delete_after FROM rt_evidence.documents WHERE id=$1", [id]);
    assert.ok(initialDeadline.delete_after > new Date());
    const appeal = (await admin.query("INSERT INTO rt_residency.cases(claim_id,kind) VALUES ($1,'appeal') RETURNING id",
      [first.claim_id])).rows[0].id;
    assert.equal((await admin.query("SELECT delete_after FROM rt_evidence.documents WHERE id=$1", [id])).rows[0].delete_after, null);
    await admin.query("UPDATE rt_residency.cases SET closed_at=clock_timestamp() WHERE id=$1", [appeal]);
    assert.ok((await admin.query("SELECT delete_after FROM rt_evidence.documents WHERE id=$1", [id])).rows[0].delete_after >= initialDeadline.delete_after);

    await admin.query("SELECT rt_access.purge_identity($1)", [owner]);
    assert.equal((await admin.query("SELECT 1 FROM rt_evidence.documents WHERE case_id=$1", [first.id])).rowCount, 0);
    assert.equal(await service.download(checker, id), null);
    const failingMaintenance = evidenceMaintenance(worker, { ...store, remove: async () => { throw new Error("Synthetic IO failure"); } });
    assert.ok((await failingMaintenance.run()).deferred >= 3);
    await admin.query("UPDATE rt_evidence.deletion_queue SET next_attempt_at=now()");
    assert.ok((await maintenance.run()).deleted >= 3);
    assert.equal((await maintenance.run()).deleted, 0);
    await assert.rejects(store.read(id), { code: "ENOENT" });

    const second = await openCase(other);
    const broken = evidenceService(runtime, { ...store, write: async (target, data) => {
      await store.write(target, data);
      throw new Error("Synthetic failure after storage write");
    } }, keys, sanitize);
    await assert.rejects(broken.upload(other, second.id, syntheticPng), /upload unavailable/);
    assert.equal((await admin.query("SELECT 1 FROM rt_evidence.documents WHERE case_id=$1", [second.id])).rowCount, 0);
    assert.equal((await maintenance.run()).deleted, 1);

    const orphan = randomUUID();
    await store.write(orphan, Buffer.from("synthetic orphan bytes"));
    const abandoned = await service.upload(other, second.id, syntheticPng);
    await admin.query("UPDATE rt_evidence.documents SET delete_after=now()-interval '1 second' WHERE id=$1", [abandoned]);
    const cleanup = await maintenance.run();
    assert.equal(cleanup.expired, 1);
    assert.equal(cleanup.deleted, 2);

    const expired = await service.upload(other, second.id, syntheticPng);
    await service.submit(other, second.id);
    await admin.query("INSERT INTO rt_access.residency_assignments(case_id,user_id) VALUES ($1,$2)", [second.id, checker]);
    await admin.query("UPDATE rt_residency.cases SET closed_at=clock_timestamp() WHERE id=$1", [second.id]);
    await admin.query("UPDATE rt_evidence.documents SET delete_after=now()-interval '1 second' WHERE id=$1", [expired]);
    assert.equal(await service.download(checker, expired), null);
    assert.equal((await maintenance.run()).expired, 1);
    const recovery = await openCase(moderator);
    const restored = await service.upload(moderator, recovery.id, syntheticPng);
    await service.submit(moderator, recovery.id);
    await admin.query("SELECT rt_access.replay_recovery('[]',now())");
    assert.equal((await admin.query("SELECT 1 FROM rt_evidence.documents WHERE id=$1", [restored])).rowCount, 0);
    assert.equal((await maintenance.run()).deleted, 1);
    assert.deepEqual(await Array.fromAsync(store.list()), []);
  } finally {
    await Promise.all(pools.map(pool => pool.end()));
    await rm(directory, { recursive: true, force: true });
  }
}
