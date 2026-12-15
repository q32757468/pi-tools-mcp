import { spawnSync } from "node:child_process";

export function findExecutableOnPath(candidates: string[]): string | null {
  for (const cmd of candidates) {
    try {
      const res = spawnSync(cmd, ["--version"], { stdio: "ignore", timeout: 3000 });
      if (!res.error && res.status === 0) {
        return cmd;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}
