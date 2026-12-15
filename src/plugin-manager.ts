import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  extractPackageSource,
  getGitPackagesRoot,
  getNpmPackagesRoot,
  isRemoteOrPackageSource,
  parsePackageSource,
  readPluginSettings,
  resolvePackageInstalledPath,
  writePluginSettings,
} from "./package-store.js";

const HOST_PROVIDED_PACKAGES = new Set([
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "@mariozechner/pi-agent-core",
  "@mariozechner/pi-ai",
  "@mariozechner/pi-coding-agent",
  "@mariozechner/pi-tui",
  "@sinclair/typebox",
  "typebox",
]);

export interface LocalExtensionEntry {
  name: string;
  path: string;
  kind: "file" | "directory";
}

export interface ConfiguredPackageEntry {
  source: string;
  scope: "user";
  installedPath?: string;
}

export interface InstallPluginOptions {
  /** Reference external local paths in settings.json instead of copying into pluginsDir/extensions. */
  link?: boolean;
  /** Skip running npm install for copied local plugin directories that declare dependencies. */
  skipDeps?: boolean;
}

export interface InstallPluginResult {
  kind: "package" | "local-copy";
  source: string;
  installedPath?: string;
}

export interface ListPluginsResult {
  pluginsDir: string;
  packages: ConfiguredPackageEntry[];
  localExtensions: LocalExtensionEntry[];
}

function runCommand(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; captureOutput?: boolean },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: options.captureOutput ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    const errorChunks: Buffer[] = [];
    if (options.captureOutput) {
      child.stdout?.on("data", (d: Buffer) => errorChunks.push(d));
      child.stderr?.on("data", (d: Buffer) => errorChunks.push(d));
    }
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const tail = Buffer.concat(errorChunks).toString("utf-8").trim().slice(-1000);
      reject(new Error(`${command} ${args.join(" ")} exited with code ${code ?? "unknown"}${tail ? `: ${tail}` : ""}`));
    });
  });
}

function getNonInteractiveGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
  };
}

function hasNonHostDependencies(packageDir: string): boolean {
  const pkgPath = path.join(packageDir, "package.json");
  if (!existsSync(pkgPath)) {
    return false;
  }
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { dependencies?: Record<string, unknown> };
    if (!pkg.dependencies || typeof pkg.dependencies !== "object") {
      return false;
    }
    return Object.keys(pkg.dependencies).some((name) => !HOST_PROVIDED_PACKAGES.has(name));
  } catch {
    return false;
  }
}

function ensureNpmManagedRoot(npmRoot: string): void {
  mkdirSync(npmRoot, { recursive: true });
  const pkgJsonPath = path.join(npmRoot, "package.json");
  if (!existsSync(pkgJsonPath)) {
    writeFileSync(
      pkgJsonPath,
      JSON.stringify({ name: "pi-tools-mcp-plugins", private: true }, null, 2) + "\n",
      "utf-8",
    );
  }
}

/**
 * Lightweight self-contained plugin manager managing `<pluginsDir>/extensions`
 * and `<pluginsDir>/settings.json` (npm packages, git repositories, and linked local extensions).
 */
export class PluginManager {
  readonly cwd: string;
  readonly pluginsDir: string;

  constructor(cwd: string, pluginsDir: string) {
    this.cwd = path.resolve(cwd);
    this.pluginsDir = path.resolve(pluginsDir);
    mkdirSync(this.pluginsDir, { recursive: true });
  }

  getExtensionsDir(): string {
    return path.join(this.pluginsDir, "extensions");
  }

  private persistPackageSource(source: string): void {
    const settings = readPluginSettings(this.pluginsDir);
    const existing = Array.isArray(settings.packages) ? [...settings.packages] : [];
    const alreadyPresent = existing.some((entry) => extractPackageSource(entry) === source);
    if (!alreadyPresent) {
      existing.push(source);
    }
    writePluginSettings(this.pluginsDir, { ...settings, packages: existing });
  }

  private removePackageSourceEntry(matcher: (source: string) => boolean): string[] {
    const settings = readPluginSettings(this.pluginsDir);
    const existing = Array.isArray(settings.packages) ? settings.packages : [];
    const removed: string[] = [];
    const kept = existing.filter((entry) => {
      const src = extractPackageSource(entry);
      if (src && matcher(src)) {
        removed.push(src);
        return false;
      }
      return true;
    });
    if (removed.length > 0) {
      writePluginSettings(this.pluginsDir, { ...settings, packages: kept });
    }
    return removed;
  }

  async install(source: string, options: InstallPluginOptions = {}): Promise<InstallPluginResult> {
    const trimmed = source.trim();
    if (!trimmed) {
      throw new Error("Plugin source cannot be empty");
    }

    if (options.link && !isRemoteOrPackageSource(trimmed)) {
      const resolvedLink = path.resolve(this.cwd, trimmed);
      if (!existsSync(resolvedLink)) {
        throw new Error(`Local plugin path does not exist: ${resolvedLink}`);
      }
      this.persistPackageSource(resolvedLink);
      return {
        kind: "package",
        source: resolvedLink,
        installedPath: resolvedLink,
      };
    }

    if (isRemoteOrPackageSource(trimmed)) {
      const parsed = parsePackageSource(trimmed);
      if (parsed.kind === "npm") {
        const npmRoot = getNpmPackagesRoot(this.pluginsDir);
        ensureNpmManagedRoot(npmRoot);
        await runCommand("npm", ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund", parsed.spec], {
          cwd: npmRoot,
        });
        this.persistPackageSource(parsed.source);
        return {
          kind: "package",
          source: parsed.source,
          installedPath: resolvePackageInstalledPath(parsed.source, this.cwd, this.pluginsDir),
        };
      }

      if (parsed.kind === "git") {
        const gitRoot = getGitPackagesRoot(this.pluginsDir);
        mkdirSync(gitRoot, { recursive: true });
        const repoDir = path.join(gitRoot, parsed.slug);
        if (existsSync(repoDir)) {
          rmSync(repoDir, { recursive: true, force: true });
        }
        const cloneArgs = ["clone", "--depth", "1", ...(parsed.ref ? ["--branch", parsed.ref] : []), parsed.cloneUrl, repoDir];
        await runCommand("git", cloneArgs, { cwd: gitRoot, env: getNonInteractiveGitEnv() });
        if (!options.skipDeps && hasNonHostDependencies(repoDir)) {
          await runCommand("npm", ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"], {
            cwd: repoDir,
          });
        }
        this.persistPackageSource(parsed.source);
        return {
          kind: "package",
          source: parsed.source,
          installedPath: repoDir,
        };
      }
    }

    const resolvedSource = path.resolve(this.cwd, trimmed);
    if (!existsSync(resolvedSource)) {
      throw new Error(
        `Local plugin path does not exist: ${resolvedSource} (if installing from npm or git, prefix with npm: or git:)`,
      );
    }

    const extensionsDir = this.getExtensionsDir();
    mkdirSync(extensionsDir, { recursive: true });

    const sourceStats = statSync(resolvedSource);
    const baseName = path.basename(resolvedSource);
    const targetPath = path.join(extensionsDir, baseName);

    if (path.resolve(targetPath) === path.resolve(resolvedSource)) {
      return {
        kind: "local-copy",
        source: trimmed,
        installedPath: targetPath,
      };
    }

    if (sourceStats.isFile()) {
      if (!baseName.endsWith(".ts") && !baseName.endsWith(".js") && !baseName.endsWith(".mjs")) {
        throw new Error(`Extension file must end with .ts, .js, or .mjs: ${resolvedSource}`);
      }
      cpSync(resolvedSource, targetPath, { force: true });
      return {
        kind: "local-copy",
        source: trimmed,
        installedPath: targetPath,
      };
    }

    if (!sourceStats.isDirectory()) {
      throw new Error(`Unsupported plugin source type: ${resolvedSource}`);
    }

    if (existsSync(targetPath)) {
      rmSync(targetPath, { recursive: true, force: true });
    }
    cpSync(resolvedSource, targetPath, {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(resolvedSource, src);
        if (!rel) return true;
        const segments = rel.split(path.sep);
        return !segments.includes(".git") && !segments.includes("node_modules");
      },
    });

    if (!options.skipDeps && hasNonHostDependencies(targetPath)) {
      await runCommand("npm", ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"], {
        cwd: targetPath,
      });
    }

    return {
      kind: "local-copy",
      source: trimmed,
      installedPath: targetPath,
    };
  }

  async remove(target: string): Promise<boolean> {
    const trimmed = target.trim();
    if (!trimmed) {
      throw new Error("Plugin name or source cannot be empty");
    }

    const extensionsDir = this.getExtensionsDir();
    if (existsSync(extensionsDir)) {
      const candidates = [
        path.join(extensionsDir, trimmed),
        path.join(extensionsDir, `${trimmed}.ts`),
        path.join(extensionsDir, `${trimmed}.js`),
        path.join(extensionsDir, `${trimmed}.mjs`),
      ];
      for (const candidate of candidates) {
        if (path.dirname(path.resolve(candidate)) === path.resolve(extensionsDir) && existsSync(candidate)) {
          rmSync(candidate, { recursive: true, force: true });
          return true;
        }
      }
    }

    const resolvedCandidate = path.resolve(this.cwd, trimmed);
    const removedSources = this.removePackageSourceEntry((src) => {
      if (src === trimmed || src === `npm:${trimmed}` || src.startsWith(`${trimmed}@`) || src.startsWith(`npm:${trimmed}@`)) {
        return true;
      }
      if (!isRemoteOrPackageSource(src)) {
        return path.resolve(this.cwd, src) === resolvedCandidate;
      }
      return false;
    });

    if (removedSources.length === 0) {
      return false;
    }

    for (const removedSrc of removedSources) {
      const parsed = parsePackageSource(removedSrc);
      if (parsed.kind === "npm") {
        const npmRoot = getNpmPackagesRoot(this.pluginsDir);
        if (existsSync(path.join(npmRoot, "package.json"))) {
          await runCommand("npm", ["uninstall", "--no-audit", "--no-fund", parsed.packageName], { cwd: npmRoot }).catch(
            () => {},
          );
        }
      } else if (parsed.kind === "git") {
        const repoDir = path.join(getGitPackagesRoot(this.pluginsDir), parsed.slug);
        if (existsSync(repoDir)) {
          rmSync(repoDir, { recursive: true, force: true });
        }
      }
    }

    return true;
  }

  async update(source?: string): Promise<void> {
    const settings = readPluginSettings(this.pluginsDir);
    const configured = Array.isArray(settings.packages) ? settings.packages : [];
    const targetTrimmed = source?.trim();

    for (const entry of configured) {
      const src = extractPackageSource(entry);
      if (!src) continue;
      if (targetTrimmed && src !== targetTrimmed && src !== `npm:${targetTrimmed}`) {
        continue;
      }
      const parsed = parsePackageSource(src);
      if (parsed.kind === "npm") {
        const npmRoot = getNpmPackagesRoot(this.pluginsDir);
        if (existsSync(path.join(npmRoot, "package.json"))) {
          await runCommand("npm", ["update", "--omit=dev", "--no-audit", "--no-fund", parsed.packageName], {
            cwd: npmRoot,
          });
        }
      } else if (parsed.kind === "git") {
        const repoDir = path.join(getGitPackagesRoot(this.pluginsDir), parsed.slug);
        if (existsSync(repoDir)) {
          await runCommand("git", ["pull", "--ff-only"], { cwd: repoDir, env: getNonInteractiveGitEnv() });
          if (hasNonHostDependencies(repoDir)) {
            await runCommand("npm", ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"], {
              cwd: repoDir,
            });
          }
        }
      }
    }
  }

  list(): ListPluginsResult {
    const settings = readPluginSettings(this.pluginsDir);
    const configuredEntries = Array.isArray(settings.packages) ? settings.packages : [];
    const packages: ConfiguredPackageEntry[] = [];

    for (const entry of configuredEntries) {
      const source = extractPackageSource(entry);
      if (!source) continue;
      packages.push({
        source,
        scope: "user",
        installedPath: resolvePackageInstalledPath(source, this.cwd, this.pluginsDir),
      });
    }

    const extensionsDir = this.getExtensionsDir();
    const localExtensions: LocalExtensionEntry[] = [];

    if (existsSync(extensionsDir)) {
      for (const entry of readdirSync(extensionsDir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") {
          continue;
        }
        const entryPath = path.join(extensionsDir, entry.name);
        if (
          entry.isFile() &&
          (entry.name.endsWith(".ts") || entry.name.endsWith(".js") || entry.name.endsWith(".mjs"))
        ) {
          localExtensions.push({ name: entry.name, path: entryPath, kind: "file" });
        } else if (entry.isDirectory()) {
          localExtensions.push({ name: entry.name, path: entryPath, kind: "directory" });
        }
      }
    }

    return {
      pluginsDir: this.pluginsDir,
      packages,
      localExtensions,
    };
  }
}
