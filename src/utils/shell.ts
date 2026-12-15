import {
  type ChildProcess,
  spawn,
  spawnSync,
} from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, win32 } from "node:path";

export interface ShellConfig {
  shell: string;
  args: string[];
  commandTransport?: "argv" | "stdin" | "env";
}

export const SHELL_COMMAND_ENV_VAR = "PI_BASH_COMMAND";
export const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"] as const;

const EXIT_STDIO_GRACE_MS = 100;

function isLegacyWslBashPath(targetPath: string): boolean {
  const normalized = win32.normalize(targetPath).toLowerCase();
  const systemRoot = process.env.SystemRoot;
  if (systemRoot) {
    if (!/^[a-z]:[\\/]/i.test(systemRoot)) return false;
    return ["System32", "Sysnative"].some(
      (directory) => normalized === win32.join(systemRoot, directory, "bash.exe").toLowerCase(),
    );
  }
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

const WINDOWS_ENV_COMMAND_RUNNER = `: "\${${SHELL_COMMAND_ENV_VAR}?pi: the command was not passed in ${SHELL_COMMAND_ENV_VAR}}"; eval -- "unset ${SHELL_COMMAND_ENV_VAR}; $${SHELL_COMMAND_ENV_VAR}"`;

function isWindowsBashPath(targetPath: string): boolean {
  const segments = win32.normalize(targetPath).toLowerCase().split("\\");
  const name = segments.pop();
  return (name === "bash.exe" || name === "bash") && !segments.includes("windowsapps");
}

function getBashShellConfig(shell: string): ShellConfig {
  if (isLegacyWslBashPath(shell)) return { shell, args: ["-s"], commandTransport: "stdin" };
  if (process.platform === "win32" && isWindowsBashPath(shell)) {
    return { shell, args: ["-c", WINDOWS_ENV_COMMAND_RUNNER], commandTransport: "env" };
  }
  return { shell, args: ["-c"] };
}

function shellPathExists(targetPath: string): boolean {
  try {
    accessSync(targetPath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutableOnPath(executable: string): string | null {
  if (process.platform === "win32") {
    try {
      const result = spawnSync("where", [executable], {
        encoding: "utf-8",
        timeout: 5000,
        windowsHide: true,
      });
      if (result.status === 0 && result.stdout) {
        const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
        if (firstMatch && shellPathExists(firstMatch)) {
          return firstMatch;
        }
      }
    } catch {
      // Ignore lookup failures.
    }
    return null;
  }

  try {
    const result = spawnSync("which", [executable], { encoding: "utf-8", timeout: 5000 });
    if (result.status === 0 && result.stdout) {
      const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
      if (firstMatch) {
        return firstMatch;
      }
    }
  } catch {
    // Ignore lookup failures.
  }
  return null;
}

const GIT_FOR_WINDOWS_SHELL_SUFFIX = win32.join("usr", "bin", "sh.exe");

function findGitBashOfGitOnPath(): string | null {
  const git = findExecutableOnPath("git.exe");
  if (!git) return null;
  const result = spawnSync(git, ["var", "GIT_SHELL_PATH"], { encoding: "utf-8", timeout: 5000, windowsHide: true });
  if (result.status !== 0) return null;
  const gitShell = win32.normalize(result.stdout.trim());
  if (!gitShell.toLowerCase().endsWith(`\\${GIT_FOR_WINDOWS_SHELL_SUFFIX}`)) return null;
  const bash = win32.join(gitShell.slice(0, -GIT_FOR_WINDOWS_SHELL_SUFFIX.length), "bin", "bash.exe");
  return shellPathExists(bash) ? bash : null;
}

export function getShellConfig(customShellPath?: string): ShellConfig {
  if (customShellPath) {
    if (shellPathExists(customShellPath)) {
      return getBashShellConfig(customShellPath);
    }
    throw new Error(`Custom shell path not found: ${customShellPath}`);
  }

  if (process.platform === "win32") {
    const candidates: string[] = [];
    if (process.env.ProgramFiles) candidates.push(`${process.env.ProgramFiles}\\Git\\bin\\bash.exe`);
    if (process.env["ProgramFiles(x86)"]) candidates.push(`${process.env["ProgramFiles(x86)"]}\\Git\\bin\\bash.exe`);

    for (const candidate of candidates) {
      if (shellPathExists(candidate)) return getBashShellConfig(candidate);
    }

    const gitBash = findGitBashOfGitOnPath();
    if (gitBash) return getBashShellConfig(gitBash);

    const bashOnPath = findExecutableOnPath("bash.exe");
    if (bashOnPath) return getBashShellConfig(bashOnPath);

    throw new Error("No bash shell found. Install Git for Windows, add bash.exe to PATH, or set bash.shellPath.");
  }

  if (shellPathExists("/bin/bash")) {
    return getBashShellConfig("/bin/bash");
  }
  const bashOnPath = findExecutableOnPath("bash");
  if (bashOnPath) {
    return getBashShellConfig(bashOnPath);
  }
  return { shell: "sh", args: ["-c"] };
}

export function cacheShellConfig(resolve: () => ShellConfig): () => ShellConfig {
  if (process.platform !== "win32") return resolve;
  let cached: ShellConfig | undefined;
  return () => {
    if (!cached || !shellPathExists(cached.shell)) {
      cached = resolve();
    }
    return cached;
  };
}

export function getPowerShellConfig(): ShellConfig {
  if (process.platform !== "win32") {
    throw new Error("The powershell tool is only available on Windows.");
  }

  let shell = findExecutableOnPath("pwsh.exe");
  const programFiles = process.env.ProgramFiles;
  if (!shell && programFiles) {
    const pwsh7 = win32.join(programFiles, "PowerShell", "7", "pwsh.exe");
    if (shellPathExists(pwsh7)) shell = pwsh7;
  }

  shell ??= findExecutableOnPath("powershell.exe");
  const systemRoot = process.env.SystemRoot;
  if (!shell && systemRoot) {
    const windowsPowerShell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (shellPathExists(windowsPowerShell)) shell = windowsPowerShell;
  }

  if (!shell) {
    throw new Error("No PowerShell executable found. Install PowerShell or add powershell.exe/pwsh.exe to PATH.");
  }

  return { shell, args: [...POWERSHELL_ARGS] };
}

export function getShellEnv(): NodeJS.ProcessEnv {
  const binDir = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "bin");
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const updatedPath = pathEntries.includes(binDir) ? currentPath : [binDir, currentPath].filter(Boolean).join(delimiter);
  return {
    ...process.env,
    [pathKey]: updatedPath,
  };
}

const trackedDetachedChildPids = new Set<number>();

export function trackDetachedChildPid(pid: number): void {
  trackedDetachedChildPids.add(pid);
}

export function untrackDetachedChildPid(pid: number): void {
  trackedDetachedChildPids.delete(pid);
}

function getTaskkillPath(): string {
  return join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
}

export function killTrackedDetachedChildren(): void {
  if (trackedDetachedChildPids.size === 0) return;
  if (process.platform === "win32") {
    const pidArgs = [...trackedDetachedChildPids].flatMap((pid) => ["/PID", String(pid)]);
    spawnSync(getTaskkillPath(), ["/F", "/T", ...pidArgs], {
      stdio: "ignore",
      timeout: 2000,
      windowsHide: true,
    });
  } else {
    for (const pid of trackedDetachedChildPids) {
      killProcessTree(pid);
    }
  }
  trackedDetachedChildPids.clear();
}

export function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      const child = spawn(getTaskkillPath(), ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
      child.once("error", () => {});
    } catch {
      // Ignore errors if taskkill fails.
    }
    return;
  }

  if (process.platform === "darwin") {
    try {
      process.kill(-pid, "SIGSTOP");
    } catch {
      // Continue with kill even if SIGSTOP failed.
    }
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited.
    }
  }
}

/** Wait for a child process without hanging forever on detached background grandchildren holding pipes open. */
export function waitForChildProcess(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let postExitTimer: NodeJS.Timeout | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;

    const cleanup = () => {
      if (postExitTimer) {
        clearTimeout(postExitTimer);
        postExitTimer = undefined;
      }
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
      child.stdout?.removeListener("data", onData);
      child.stderr?.removeListener("data", onData);
    };

    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(code);
    };

    const maybeFinalizeAfterExit = () => {
      if (!exited || settled) return;
      if (stdoutEnded && stderrEnded) {
        finalize(exitCode);
      }
    };

    const armIdleTimer = () => {
      if (postExitTimer) clearTimeout(postExitTimer);
      postExitTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
    };

    const onData = () => {
      if (exited && !settled) armIdleTimer();
    };
    const onStdoutEnd = () => {
      stdoutEnded = true;
      maybeFinalizeAfterExit();
    };
    const onStderrEnd = () => {
      stderrEnded = true;
      maybeFinalizeAfterExit();
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onExit = (code: number | null) => {
      exited = true;
      exitCode = code;
      maybeFinalizeAfterExit();
      if (!settled) armIdleTimer();
    };
    const onClose = (code: number | null) => {
      finalize(code);
    };

    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}
