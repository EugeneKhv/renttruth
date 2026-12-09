import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { verifyEvidencePipeline } from "../evidence/smoke.mjs";
import { residencyUploadsAllowed } from "../../src/lib/server/evidence-gate.ts";

const modules = ["evidence.ts", "evidence-files.ts", "evidence-processing.ts"].map(
  name => new URL("../../src/lib/server/" + name, import.meta.url).href,
);
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only" && modules.includes(context.parentURL)) {
      return { url: "data:text/javascript,export%20{}", shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const [mode, report, completed, ...extra] = process.argv.slice(2);
const connections = {
  probe: "RENTTRUTH_MONITOR_PROBE_DATABASE_URL",
  sessions: "RENTTRUTH_SESSION_JANITOR_DATABASE_URL",
  backup: "RENTTRUTH_BACKUP_REPORTER_DATABASE_URL",
};
let writer;
try {
  if (!Object.hasOwn(connections, mode) || extra.length || (mode !== "backup" && report !== undefined)) {
    throw new Error("Usage: node scripts/monitoring/observe.mjs <probe|sessions|backup STATE [VERIFIED_COMPLETION_UTC]>");
  }
  const { evidencePool } = await import("../../src/lib/server/evidence.ts");
  writer = evidencePool(process.env[connections[mode]] ?? "");
  if (mode === "sessions") {
    const sql = await readFile(new URL("../auth/cleanup-sessions.sql", import.meta.url), "utf8");
    const client = await writer.connect();
    try {
      await client.query(sql);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      await client.query("SELECT rt_monitor.record_session_failure()").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } else if (mode === "backup") {
    if (!["healthy", "warning", "unavailable", "not_configured", "not_verified"].includes(report) ||
        (report === "healthy" ? !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(completed ?? "")
          : completed !== undefined)) throw new Error("Invalid backup observation");
    await writer.query("SELECT rt_monitor.record_backup($1,$2)", [report, completed ?? null]);
  } else {
    let catalog;
    let catalogState = "not_configured";
    try {
      if (process.env.DATABASE_URL?.trim()) {
        catalog = evidencePool(process.env.DATABASE_URL);
        const result = await catalog.query("SELECT 1 FROM public.catalog_public_building_profiles LIMIT 1");
        catalogState = result.rowCount ? "healthy" : "warning";
      }
    } catch {
      catalogState = "unavailable";
    } finally {
      await catalog?.end();
    }
    await writer.query("SELECT rt_monitor.record_probe('catalog',$1)", [catalogState]);
    await writer.query("SELECT rt_monitor.observe_wal()").catch(() => { process.exitCode = 1; });

    let pipelineState = "not_verified";
    if (residencyUploadsAllowed()) {
      try {
        const { createEvidenceProcessor, evidenceFormat } = await import("../../src/lib/server/evidence-processing.ts");
        const processEvidence = createEvidenceProcessor(
          process.env.RENTTRUTH_EVIDENCE_CLAMD_SOCKET ?? "/run/clamav/clamd.ctl",
          process.env.RENTTRUTH_EVIDENCE_SANITIZER ?? "",
        );
        await verifyEvidencePipeline(processEvidence, evidenceFormat);
        pipelineState = "healthy";
      } catch {
        pipelineState = "unavailable";
      }
    }
    await writer.query("SELECT rt_monitor.record_probe('document_pipeline',$1)", [pipelineState]);
    if ([catalogState, pipelineState].includes("unavailable")) process.exitCode = 1;
  }
} catch {
  console.error("Monitoring operation failed. Check the mode, inputs and dedicated database login.");
  process.exitCode = 1;
} finally {
  hook.deregister();
  await writer?.end();
}
