#!/usr/bin/env node
import * as semanticd from "@myceliumhq/semanticd";
import { createAdapter } from "./semantic-adapter.js";

// Thin binary: the adapter is real TypeScript, passed directly to
// runSemanticd() and checked at compile time -- nothing here is resolved from a
// module specifier/export name pair at runtime.
const mode = process.env.SIG_SEMANTICD_MODE ?? "legacy";
if (mode !== "legacy" && mode !== "add-only") {
  throw new Error("SIG_SEMANTICD_MODE must be legacy or add-only");
}
if (
  mode === "add-only" &&
  (!("ADD_ONLY_RECOVERY_API" in semanticd) || semanticd.ADD_ONLY_RECOVERY_API !== 1)
) {
  throw new Error("SIG_SEMANTICD_MODE=add-only requires a compatible semanticd");
}
const adapter = createAdapter();
const selectedAdapter = mode === "add-only" ? { ...adapter, mode: "add-only" as const } : adapter;
semanticd.runSemanticd(selectedAdapter).catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
