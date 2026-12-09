import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";

test("administration documentation matches the published casework and current access contracts", async () => {
  const docs = new URL("../docs/", import.meta.url);
  const expectations = {
    "DATABASE_ARCHITECTURE.md": [/Одобренные отзывы и официальные ответы публикуются/, /сохранённую версию дела/],
    "ADMIN_PANEL.md": [/Representatives.*действующими или прежними связями/],
    "RESIDENCY_ASSIGNMENTS.md": [/Версия есть у свободного и назначенного дела/, /HTTP 409/],
    "RESIDENCY_VERIFICATION.md": [
      /assign_application\(case_id, reviewer, expected_reviewer, expected_revision, reason\)/,
      /revoke_assignment\(case_id, expected_reviewer, expected_revision, reason\)/,
    ],
    "SECURITY_AUDIT.md": [/rt_access\.recent_residency_audit.*90 суток/],
    "SYSTEM_MONITORING.md": [/archive_mode.*archive_command.*archive_library/, /Not verified.*фактического сохранения WAL/],
    "LANDLORD_RESPONSES.md": [/очередь \*\*Representatives\*\*.*прежняя связь/i],
  };
  for (const [file, checks] of Object.entries(expectations)) {
    const url = new URL(file, docs);
    const content = await readFile(url, "utf8");
    for (const check of checks) assert.match(content, check, file);
    for (const [, target] of content.matchAll(/\]\(((?:\.\.\/)?[\w/.-]+\.(?:md|sql))(?:#[^)]*)?\)/g)) {
      assert.ok((await stat(new URL(target, url))).isFile(), file + " links to " + target);
    }
  }
});
