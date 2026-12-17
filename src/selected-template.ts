import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// The synchronous Core stays synchronous. Loading YAML is exclusive to the
// explicitly selected template path (the supported Node runtime can require ESM).
export function selectedTemplate(): typeof import("./template.js") {
  return require("./template.js") as typeof import("./template.js");
}
