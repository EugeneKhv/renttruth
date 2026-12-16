import { readCachedBlock } from "@/lib/server/city-data/runtime";
import { HousingPanel } from "./housing-panel";

/** Server-renders only what is already cached; HPD is never called while the page loads. */
export async function HousingConditions({ bin }: { bin: string }) {
  const [violations, complaints] = await Promise.all([
    readCachedBlock(bin, "hpd-violations"),
    readCachedBlock(bin, "hpd-complaints"),
  ]);
  const initial = (outcome: typeof violations) => outcome.kind === "envelope" ? outcome.envelope : null;
  const enabled = (outcome: typeof violations) => !(outcome.kind === "error" && outcome.error === "not_found");
  return (
    <HousingPanel bin={bin}
      violations={enabled(violations) ? { initial: initial(violations) } : null}
      complaints={enabled(complaints) ? { initial: initial(complaints) } : null} />
  );
}
