import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";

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
  packages: ReturnType<DefaultPackageManager["listConfiguredPackages"]>;
  localExtensions: LocalExtensionEntry[];
}

function isRemoteOrPackageSource(source: string): boolean {
  if (source.startsWith("npm:") || source.startsWith("git:")) {
    return true;
  }
  return /^(?:https?|ssh):\/\//i.test(source) || /^git@[^:]+:/i.test(source);
}

function runNpmInstallInDir(dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "npm",
      ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"],
      {
        cwd: dir,
        stdio: "inherit",
      },
    );
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`npm install exited with code ${code ?? "unknown"}`));
      }
    });
  });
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

export class PluginManager {
  readonly cwd: string;
  readonly pluginsDir: string;
  readonly settingsManager: SettingsManager;
  readonly packageManager: DefaultPackageManager;

  constructor(cwd: string, pluginsDir: string) {
    this.cwd = path.resolve(cwd);
    this.pluginsDir = path.resolve(pluginsDir);
    mkdirSync(this.pluginsDir, { recursive: true });
    this.settingsManager = SettingsManager.create(this.cwd, this.pluginsDir, {
      projectTrusted: false,
    });
    this.packageManager = new DefaultPackageManager({
      cwd: this.cwd,
      agentDir: this.pluginsDir,
      settingsManager: this.settingsManager,
    });
  }

  getExtensionsDir(): string {
    return path.join(this.pluginsDir, "extensions");
  }

  async install(source: string, options: InstallPluginOptions = {}): Promise<InstallPluginResult> {
    const trimmed = source.trim();
    if (!trimmed) {
      throw new Error("Plugin source cannot be empty");
    }

    if (isRemoteOrPackageSource(trimmed) || options.link) {
      await this.packageManager.installAndPersist(trimmed, { local: false });
      await this.settingsManager.flush();
      const installedPath = this.packageManager.getInstalledPath(trimmed, "user");
      return {
        kind: "package",
        source: trimmed,
        installedPath,
      };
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
      if (!baseName.endsWith(".ts") && !baseName.endsWith(".js")) {
        throw new Error(`Extension file must end with .ts or .js: ${resolvedSource}`);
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
      await runNpmInstallInDir(targetPath);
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
      ];
      for (const candidate of candidates) {
        if (path.dirname(path.resolve(candidate)) === path.resolve(extensionsDir) && existsSync(candidate)) {
          rmSync(candidate, { recursive: true, force: true });
          return true;
        }
      }
    }

    const tryRemovePackage = async (source: string): Promise<boolean> => {
      const configured = this.packageManager.listConfiguredPackages();
      const hasMatch = configured.some(
        (pkg) => pkg.source === source || pkg.source.startsWith(`${source}@`),
      );
      if (!hasMatch && source === trimmed) {
        return false;
      }
      const removed = await this.packageManager.removeAndPersist(source, { local: false });
      await this.settingsManager.flush();
      return removed;
    };

    if (await tryRemovePackage(trimmed)) {
      return true;
    }

    if (!isRemoteOrPackageSource(trimmed)) {
      const removedWithNpmPrefix = await tryRemovePackage(`npm:${trimmed}`);
      if (removedWithNpmPrefix) {
        return true;
      }
    }

    // Fallback: let DefaultPackageManager match normalized source strings directly.
    const removed = await this.packageManager.removeAndPersist(trimmed, { local: false });
    await this.settingsManager.flush();
    return removed;
  }

  async update(source?: string): Promise<void> {
    await this.packageManager.update(source);
    await this.settingsManager.flush();
  }

  list(): ListPluginsResult {
    const packages = this.packageManager.listConfiguredPackages();
    const extensionsDir = this.getExtensionsDir();
    const localExtensions: LocalExtensionEntry[] = [];

    if (existsSync(extensionsDir)) {
      for (const entry of readdirSync(extensionsDir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") {
          continue;
        }
        const entryPath = path.join(extensionsDir, entry.name);
        if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".js"))) {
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
