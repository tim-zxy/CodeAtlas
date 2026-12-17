import { readFileSync } from "node:fs";
export const version: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

export const contracts = {api:1,skill:1,template:1,taskEnvelope:1} as const;

export function checkSkillCompatibility(body:string) {
  const marker = /^<!-- codeatlas-skill schema=(\d+) api=(\d+) -->$/m.exec(body);
  if (marker && (Number(marker[1])!==contracts.skill || Number(marker[2])!==contracts.api))
    throw Error("INCOMPATIBLE_SKILL_API");
  if (!marker && body.includes("<!-- codeatlas-skill ")) throw Error("INVALID_SKILL_VERSION");
}
