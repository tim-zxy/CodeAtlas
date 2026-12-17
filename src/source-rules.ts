import {posix} from "node:path";

// Baseline c0333b83, allowed + visible, normalized LF; version 1 never follows a later matcher.
export const readRulesV1 = {version:1, node:"24.15.0", implementation:"d4a87adcd6b9dc579fe9149e7438e16ab80423fc9a0794ec94e826cf6a99f01e"} as const;
export const currentGuardVersion = 1;

const excludes = [
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".cache", ".ssh", ".aws", ".azure", ".gnupg", ".config", ".codex", ".docker", ".kube", ".keyrings",
];
export function permittedV1(path: string) {
  return !path
    .split("/")
    .some(
      (p, i, parts) =>
        (i < parts.length - 1 && excludes.includes(p.toLowerCase())) ||
        /^\.env($|\.)|^(?:credentials?(?:\..*)?|secrets?(?:\..*)?|codeatlas\.db(?:-wal|-shm)?|auth\.json|\.pypirc|\.npmrc|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519))$|\.(pem|key|pfx|p12)$/i.test(p),
    );
}

export function liveAllows(path:string) {
  return permittedV1(path);
}
export function visibleAtSnapshot(path:string,view?:{include:string[];exclude:string[]},live=liveAllows) {
  if(process.versions.node!==readRulesV1.node) throw Error("SOURCE_UNAVAILABLE");
  return permittedV1(path) && live(path) &&
    (!view || ((!view.include.length || view.include.some(p=>posix.matchesGlob(path,p))) &&
    !view.exclude.some(p=>posix.matchesGlob(path,p))));
}
