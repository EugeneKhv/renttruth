import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syntheticPng } from "./evidence-integration.mjs";

export const syntheticBin = "1000099";
export const beginApplication = { bin: syntheticBin, kind: "current", departure: null, document: "lease", linkage: "independent_record" };

export async function seedResidencyBuilding(admin) {
  const existing = await admin.query("SELECT building_id FROM public.building_identifiers WHERE identifier_type='bin' AND identifier_value=$1", [syntheticBin]);
  if (existing.rowCount) return existing.rows[0].building_id;
  const building = randomUUID();
  const batch = randomUUID();
  await admin.query(`INSERT INTO public.buildings(id,source_name,retrieved_at,published_at) VALUES ($1,'Synthetic catalog',now(),now())`, [building]);
  await admin.query(`INSERT INTO public.building_identifiers(building_id,identifier_type,identifier_value,source_name,retrieved_at,verified_at)
    VALUES ($1,'bin',$2,'Synthetic catalog',now(),now())`, [building, syntheticBin]);
  await admin.query(`INSERT INTO public.building_addresses(building_id,borough_code,house_number,street_name,postal_code,is_primary,source_name,retrieved_at)
    VALUES ($1,1,'999','Synthetic Example Way','10001',true,'NYC PAD (bc8t-ecyu)',now())`, [building]);
  await admin.query(`INSERT INTO catalog_import.import_runs(id,scope,snapshot_sha256,rules_version,eligible_bins,processed_bins,inserted_buildings,updated_buildings,unchanged_buildings)
    VALUES ($1,'full',repeat('c',64),3,1,1,1,0,0)`, [batch]);
  await admin.query(`INSERT INTO catalog_import.building_publication_evidence
    (building_id,bin,import_run_id,rules_version,snapshot_sha256,expected_addresses,expected_identifiers,issues,verified_address_count)
    SELECT a.building_id,$2,$3,3,repeat('c',64),
      jsonb_build_array(jsonb_build_object('boroughCode',a.borough_code,'houseNumber',a.house_number,
        'streetName',a.street_name,'postalCode',a.postal_code,'sourceName',a.source_name,'sourceRecordId',a.source_record_id,'sourceUpdatedAt',a.source_updated_at)),
      jsonb_build_array(jsonb_build_object('identifierType',i.identifier_type,'identifierValue',i.identifier_value,
        'sourceName',i.source_name,'sourceRecordId',i.source_record_id,'sourceUpdatedAt',i.source_updated_at)),
      '[]'::jsonb,1
    FROM public.building_addresses a JOIN public.building_identifiers i USING(building_id) WHERE a.building_id=$1`, [building, syntheticBin, batch]);
  assert.equal((await admin.query("SELECT FROM public.catalog_public_building_profiles WHERE bin=$1", [syntheticBin])).rowCount, 1);
  return building;
}

export async function residencyHarness(t, admin, url, password, services, prefix) {
  const roles = ["renttruth_residency_applicant", "renttruth_residency_verifier", "renttruth_evidence_runtime", "renttruth_access_operator"];
  const pools = [];
  for (const [index, role] of roles.entries()) {
    const login = "residency_" + prefix + "_" + index;
    await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}'; GRANT ${role} TO ${login}`);
    const connection = new URL(url);
    connection.username = login;
    connection.password = password;
    pools.push(services.evidencePool(connection.href));
  }
  t.after(() => Promise.all(pools.map(pool => pool.end())));
  const directory = await mkdtemp(join(tmpdir(), "renttruth-residency-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await services.createFileEvidenceStore(directory);
  const evidence = services.evidenceService(pools[2], store,
    { active: "synthetic", keys: new Map([["synthetic", randomBytes(32)]]) },
    async contents => ({ mediaType: "image/png", contents }));
  return {
    session: services.readAccountSession,
    pool: staff => pools[staff ? 1 : 0],
    files: async () => evidence,
    uploadsAllowed: () => true,
    assign: (caseId, reviewer) => pools[3].query("SELECT rt_residency.assign_application($1,$2)", [caseId, reviewer]),
    pendingAssignments: () => pools[3].query("SELECT * FROM rt_residency.pending_assignments()"),
  };
}

export async function checkResidencyWorkflow(t, admin, url, password, services, origin) {
  const building = await seedResidencyBuilding(admin);
  const harness = await residencyHarness(t, admin, url, password, services, "workflow");
  async function actor(role = "user", verified = true, totp = role !== "user") {
    const id = randomUUID();
    await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified","twoFactorEnabled")
      VALUES ($1,'',$1 || '@example.test',$2,$3)`, [id, verified, totp]);
    if (role !== "user") await admin.query("UPDATE rt_access.principals SET role=$2 WHERE user_id=$1", [id, role]);
    await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
      VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [id]);
    if (totp) await admin.query("INSERT INTO rt_access.session_assurance(session_id,method) VALUES ($1,'totp')", [id]);
    return { session: { id }, policy: { role, method: totp ? "totp" : null, staffAlive: true } };
  }
  const owner = await actor();
  const outsider = await actor();
  const unverified = await actor("user", false);
  const reviewer = await actor("moderator");
  const independent = await actor("moderator");
  const adminActor = await actor("admin");
  const noFactor = await actor("moderator", true, false);
  const post = (operation, session, data = {}, caseId, originValue = origin) => services.residencyRequest(
    new Request(origin + "/api/residency/" + operation, {
      method: "POST", headers: { Origin: originValue, "Content-Type": caseId ? "application/octet-stream" : "application/json",
        ...(caseId ? { "X-Residency-Case": caseId } : {}) },
      body: caseId ? syntheticPng : JSON.stringify(data),
    }), operation, { ...harness, session: async () => session });
  assert.equal((await post("begin", null, beginApplication)).status, 401);
  assert.equal((await post("begin", unverified, beginApplication)).status, 404);
  assert.equal((await post("begin", owner, beginApplication, undefined, "https://other.example.test")).status, 403);
  assert.equal((await post("begin", owner, { ...beginApplication, kind: "former", departure: "2001-07-16" })).status, 400);
  const first = await post("begin", owner, { ...beginApplication, document: "other_official" });
  assert.equal(first.status, 201);
  const caseId = (await first.json()).id;
  assert.equal((await admin.query(`SELECT r.building_id FROM rt_residency.cases c
    JOIN rt_residency.claims r ON r.id=c.claim_id WHERE c.id=$1`, [caseId])).rows[0].building_id, building);
  assert.deepEqual((await (await post("list", outsider)).json()).cases, []);
  assert.equal((await post("upload", outsider, {}, caseId)).status, 404);
  assert.equal((await post("submit", owner, { caseId })).status, 400);
  assert.equal((await post("upload", owner, {}, caseId)).status, 201);
  assert.equal((await post("submit", owner, { caseId })).status, 200);
  assert.ok((await harness.pendingAssignments()).rows.some(row => row.case_id === caseId));
  await assert.rejects(harness.pool(false).query("SELECT * FROM rt_residency.pending_assignments()"), { code: "42501" });
  await harness.assign(caseId, reviewer.session.id + "@example.test");
  assert.ok(!(await harness.pendingAssignments()).rows.some(row => row.case_id === caseId));
  await assert.rejects(harness.assign(caseId, owner.session.id), { code: "42501" });
  assert.equal((await post("queue", noFactor)).status, 403);
  assert.deepEqual((await (await post("queue", adminActor)).json()).cases, []);
  const assigned = (await (await post("queue", reviewer)).json()).cases;
  assert.equal(assigned[0].id, caseId);
  const documentId = assigned[0].documents[0].id;
  assert.equal((await post("download", adminActor, { documentId })).status, 404);
  const wholeFile = await post("download", reviewer, { documentId });
  assert.deepEqual(Buffer.from(await wholeFile.arrayBuffer()), syntheticPng);
  assert.match(wholeFile.headers.get("cache-control"), /no-store/);
  const decide = (who, id, decision, reason, confirmed = false, corroborated = false) =>
    post("decide", who, { caseId: id, decision, reason, confirmed, corroborated });
  assert.equal((await decide(reviewer, caseId, "needs_more", "identity_link")).status, 200);
  assert.equal((await post("submit", owner, { caseId })).status, 400);
  assert.equal((await post("upload", owner, {}, caseId)).status, 201);
  assert.equal((await post("submit", owner, { caseId })).status, 200);
  assert.equal((await decide(reviewer, caseId, "refused", "identity_link")).status, 200);
  const closed = (await (await post("list", owner)).json()).cases[0];
  assert.equal(closed.reason, "identity_link");
  assert.equal(closed.can_appeal, true);
  assert.equal((await post("appeal", owner, { caseId })).status, 200);
  const appeal = (await (await post("list", owner)).json()).cases.find(item => item.kind === "appeal");
  await assert.rejects(harness.assign(appeal.id, reviewer.session.id), { code: "42501" });
  await harness.assign(appeal.id, independent.session.id);
  assert.equal((await decide(reviewer, appeal.id, "approved", "confirmed", true)).status, 404);
  assert.equal((await decide(independent, appeal.id, "approved", "confirmed")).status, 400);
  assert.equal((await decide(independent, appeal.id, "approved", "confirmed", true)).status, 400);
  assert.equal((await decide(independent, appeal.id, "approved", "confirmed", true, true)).status, 200);
  assert.equal((await decide(independent, appeal.id, "suspended", "authenticity")).status, 200);
  assert.equal((await decide(independent, appeal.id, "revoked", "authenticity")).status, 200);
  assert.equal((await admin.query("SELECT status FROM rt_residency.claims WHERE account_id=$1", [owner.session.id])).rows[0].status, "revoked");

  for (let n = 0; n < 3; n++) await post("begin", owner, beginApplication);
  assert.equal((await post("begin", owner, beginApplication)).status, 429);
  await admin.query("SELECT rt_access.purge_identity($1)", [owner.session.id]);
  assert.equal((await post("download", reviewer, { documentId })).status, 404);
  assert.equal((await admin.query("SELECT FROM rt_evidence.deletion_queue WHERE id=$1", [documentId])).rowCount, 1);
  const quota = await Promise.all(Array.from({ length: 13 }, () =>
    harness.pool(false).query("SELECT rt_residency.take_quota($1,'upload') AS allowed", [unverified.session.id])
      .catch(error => error.code),
  ));
  assert.ok(quota.every(code => code === "42501"));
  const uploadQuota = await Promise.all(Array.from({ length: 13 }, () =>
    harness.pool(false).query("SELECT rt_residency.take_quota($1,'upload') AS allowed", [outsider.session.id]),
  ));
  assert.equal(uploadQuota.filter(result => result.rows[0].allowed).length, 12);
  const draft = await post("begin", outsider, beginApplication);
  const recoveryCase = (await draft.json()).id;
  await admin.query("DELETE FROM rt_residency.action_quota WHERE account_id=$1 AND action='upload'", [outsider.session.id]);
  assert.equal((await post("upload", outsider, {}, recoveryCase)).status, 201);
  assert.equal((await post("submit", outsider, { caseId: recoveryCase })).status, 200);
  await admin.query("SELECT rt_access.replay_recovery('[]', now())");
  assert.equal((await admin.query("SELECT workflow_stage FROM rt_residency.cases WHERE id=$1", [recoveryCase])).rows[0].workflow_stage, "needs_more");
  assert.equal((await admin.query("SELECT FROM rt_evidence.documents WHERE case_id=$1", [recoveryCase])).rowCount, 0);
}
