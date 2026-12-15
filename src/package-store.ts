import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export type PackageEntry = string | { source: string; [key: string]: unknown };

export interface PluginSettingsData {
  packages?: PackageEntry[];
  extensions?: string[];
  [key: string]: unknown;
}

export interface ParsedNpmSpec {
  kind: "npm";
  source: string;
  spec: string;
  packageName: string;
  versionOrTag?: string;
}

export interface ParsedGitSpec {
  kind: "git";
  source: string;
  cloneUrl: string;
  ref?: string;
  slug: string;
}

export interface ParsedLocalSpec {
  kind: "local";
  source: string;
}

export type ParsedPackageSource = ParsedNpmSpec | ParsedGitSpec | ParsedLocalSpec;

export function getSettingsFilePath(pluginsDir: string): string {
  return path.join(path.resolve(pluginsDir), "settings.json");
}

export function getNpmPackagesRoot(pluginsDir: string): string {
  return path.join(path.resolve(pluginsDir), "npm");
}

export function getGitPackagesRoot(pluginsDir: string): string {
  return path.join(path.resolve(pluginsDir), "git");
}

export function readPluginSettings(pluginsDir: string): PluginSettingsData {
  const settingsPath = getSettingsFilePath(pluginsDir);
  if (!existsSync(settingsPath)) {
    return {};
  }
  try {
    const raw = JSON.parse(readFileSync(settingsPath, "utf-8")) as unknown;
    return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as PluginSettingsData) : {};
  } catch {
    return {};
  }
}

export function writePluginSettings(pluginsDir: string, data: PluginSettingsData): void {
  const resolvedDir = path.resolve(pluginsDir);
  mkdirSync(resolvedDir, { recursive: true });
  writeFileSync(getSettingsFilePath(resolvedDir), `${JSON.stringify(data, null, 2)}\n`, "utf-8");
}

export function extractPackageSource(entry: PackageEntry): string | undefined {
  if (typeof entry === "string") {
    return entry.trim() || undefined;
  }
  if (typeof entry === "object" && entry !== null && typeof entry.source === "string") {
    return entry.source.trim() || undefined;
  }
  return undefined;
}

export function isRemoteOrPackageSource(source: string): boolean {
  if (source.startsWith("npm:") || source.startsWith("git:")) {
    return true;
  }
  return /^(?:https?|ssh):\/\//i.test(source) || /^git@[^:]+:/i.test(source);
}

/** Parse a `npm:...`, `git:...`/`https://...`/`git@...`, or local path plugin source string. */
export function parsePackageSource(rawSource: string): ParsedPackageSource {
  const source = rawSource.trim();

  if (source.startsWith("npm:")) {
    const spec = source.slice("npm:".length).trim();
    const match = /^((?:@[^/]+\/)?[^@]+)(?:@(.+))?$/.exec(spec);
    const packageName = match?.[1] ?? spec;
    const versionOrTag = match?.[2];
    return {
      kind: "npm",
      source,
      spec,
      packageName,
      ...(versionOrTag ? { versionOrTag } : {}),
    };
  }

  if (source.startsWith("git:") || /^(?:https?|ssh):\/\//i.test(source) || /^git@[^:]+:/i.test(source)) {
    const withoutPrefix = source.startsWith("git:") ? source.slice("git:".length).trim() : source;
    let urlPart = withoutPrefix;
    let ref: string | undefined;

    // Split trailing `@ref` while preserving SSH `git@host:...` user prefix.
    const atSearchStart = urlPart.startsWith("git@") ? urlPart.indexOf(":") : 0;
    const lastAt = urlPart.lastIndexOf("@");
    if (lastAt > Math.max(0, atSearchStart)) {
      ref = urlPart.slice(lastAt + 1) || undefined;
      urlPart = urlPart.slice(0, lastAt);
    }

    let cloneUrl = urlPart;
    if (source.startsWith("git:") && !/^(?:https?|ssh|file):\/\//i.test(cloneUrl) && !/^git@/.test(cloneUrl)) {
      cloneUrl = `https://${cloneUrl}`;
    }

    const repoName = cloneUrl.replace(/\.git$/i, "").split(/[/:]/).filter(Boolean).pop() ?? "repo";
    const safeName = repoName.replace(/[^a-zA-Z0-9._-]/g, "-");
    const hash = createHash("sha1").update(source).digest("hex").slice(0, 8);
    return {
      kind: "git",
      source,
      cloneUrl,
      ...(ref ? { ref } : {}),
      slug: `${safeName}-${hash}`,
    };
  }

  return { kind: "local", source };
}

/** Resolve the installed filesystem path for a configured package entry, if present. */
export function resolvePackageInstalledPath(
  source: string,
  cwd: string,
  pluginsDir: string,
): string | undefined {
  const parsed = parsePackageSource(source);

  if (parsed.kind === "npm") {
    const pkgDir = path.join(getNpmPackagesRoot(pluginsDir), "node_modules", parsed.packageName);
    return existsSync(pkgDir) ? pkgDir : undefined;
  }

  if (parsed.kind === "git") {
    const repoDir = path.join(getGitPackagesRoot(pluginsDir), parsed.slug);
    return existsSync(repoDir) ? repoDir : undefined;
  }

  const candidate = path.isAbsolute(parsed.source) ? parsed.source : path.resolve(cwd, parsed.source);
  return existsSync(candidate) ? candidate : undefined;
}
