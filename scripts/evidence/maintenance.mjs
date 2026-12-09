import { registerHooks } from "node:module";

const serverModules = new Set(["evidence.ts", "evidence-files.ts", "evidence-processing.ts"].map(
  name => new URL("../../src/lib/server/" + name, import.meta.url).href,
));
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only" && serverModules.has(context.parentURL)) {
      return { url: "data:text/javascript,export%20{}", shortCircuit: true };
    }
    return next(specifier, context);
  },
});

let pool;
let started = false;
const operation = process.argv[2];
try {
  if (process.argv.length !== 3 || !["prune", "rotate"].includes(operation)) {
    throw new Error("Invalid operation");
  }
  process.env.NODE_ENV = "production";
  const { evidenceMaintenance, evidencePool } = await import("../../src/lib/server/evidence.ts");
  const { createFileEvidenceStore, readEvidenceKeys } = await import("../../src/lib/server/evidence-files.ts");
  pool = evidencePool(process.env.RENTTRUTH_EVIDENCE_MAINTENANCE_DATABASE_URL ?? "");
  const store = await createFileEvidenceStore(process.env.RENTTRUTH_EVIDENCE_DIRECTORY ?? "");
  const maintenance = evidenceMaintenance(pool, store);
  started = true;
  const counts = operation === "prune" ? await maintenance.run() :
    await maintenance.rotate(await readEvidenceKeys(process.env.RENTTRUTH_EVIDENCE_KEYRING ?? ""));
  console.log("Evidence maintenance", counts);
  if (counts.deferred || counts.unavailable) process.exitCode = 1;
} catch {
  if (operation === "prune" && !started) {
    await pool?.query("SELECT rt_monitor.record_evidence_cleanup(false)").catch(() => {});
  }
  console.error("Evidence maintenance failed");
  process.exitCode = 1;
} finally {
  hook.deregister();
  await pool?.end();
}
