import { statfsSync } from "node:fs";

export function diskSpace(path: string) {
  const disk = statfsSync(path, { bigint: true });
  const availableBytes = Number(disk.bavail * disk.bsize);
  const reserveBytes = 64 * 1024 * 1024;
  return { availableBytes, reserveBytes, lowSpace: availableBytes < reserveBytes };
}
