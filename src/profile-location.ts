import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

function installedDataHome() {
  const locator = new URL("../../data-home.json", import.meta.url);
  if (!existsSync(new URL("../../runtime/node.exe", import.meta.url)) || !existsSync(locator))
    return undefined;
  const { dataHome } = JSON.parse(readFileSync(locator, "utf8").replace(/^\uFEFF/, ""));
  if (typeof dataHome !== "string" || !isAbsolute(dataHome))
    throw Error("INVALID_INSTALL_LOCATOR");
  return dataHome;
}

export function resolveProfileDirectory(home?: string, profile = process.env.CODEATLAS_PROFILE ?? "default") {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(profile) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(profile))
    throw Error("INVALID_PROFILE");
  const dataHome = home ?? process.env.CODEATLAS_HOME ?? installedDataHome() ??
    (process.platform === "win32"
      ? join(process.env.LOCALAPPDATA ?? homedir(), "CodeAtlas")
      : join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "codeatlas"));
  return resolve(dataHome, "profiles", profile);
}
