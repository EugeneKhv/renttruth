import { runCli } from "./publication.mts";

runCli().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Catalog publication failed");
  process.exitCode = 1;
});
