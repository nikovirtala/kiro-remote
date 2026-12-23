import { loadLatest } from "./log.ts";
import { buildReport } from "./report.ts";

const loaded = loadLatest();
if (!loaded) {
  console.error("No results yet: run `pnpm probe` first.");
  process.exit(1);
}
console.log(buildReport(loaded.snapshot, loaded.requests));
