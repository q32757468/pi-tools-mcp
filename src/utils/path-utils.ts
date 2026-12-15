import { constants, lstatSync } from "node:fs";
import { access, lstat, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve as nodeResolvePath, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export interface PathInputOptions {
  trim?: boolean;
  expandTilde?: boolean;
  homeDir?: string;
}

function getPlatformPathApi(): typeof win32 {
  return process.platform === "win32" ? win32 : posix;
}

/** Case-normalized comparison key on Windows, exact resolved path elsewhere. */
export function getPathComparisonKey(targetPath: string): string {
  const pathApi = getPlatformPathApi();
  const resolved = pathApi.resolve(targetPath);
  return pathApi === win32 ? resolved.toLowerCase() : resolved;
}

/** Convert Git Bash, MSYS, Cygwin, and WSL drive paths to native Windows paths. */
export function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const suffix = match[2]?.replaceAll("/", "\\");
  return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

export function normalizePath(input: string, options: PathInputOptions = {}): string {
  let normalized = options.trim ? input.trim() : input;

  if (process.platform === "win32") {
    normalized = normalizeWindowsShellPath(normalized);
  }

  if (options.expandTilde ?? true) {
    const home = options.homeDir ?? homedir();
    if (normalized === "~") return home;
    if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
      return join(home, normalized.slice(2));
    }
  }

  if (/^file:\/\//.test(normalized)) {
    return fileURLToPath(normalized);
  }

  return normalized;
}

export function resolvePath(input: string, baseDir: string = process.cwd(), options: PathInputOptions = {}): string {
  const normalized = normalizePath(input, options);
  const normalizedBaseDir = normalizePath(baseDir);
  return isAbsolute(normalized) ? nodeResolvePath(normalized) : nodeResolvePath(normalizedBaseDir, normalized);
}

/** Check local path access following symlinks consistently across POSIX and Windows. */
export async function checkLocalFileAccess(absolutePath: string, mode: number = constants.F_OK): Promise<void> {
  await access(absolutePath, mode);
  if (process.platform === "win32") {
    // Windows fs.access checks the reparse point itself without following symlinks;
    // stat follows the link so dangling symlinks reject with ENOENT like POSIX access().
    await stat(absolutePath);
  }
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await checkLocalFileAccess(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export function expandPath(filePath: string): string {
  return normalizePath(filePath);
}

/** Resolve a path relative to cwd as written (`write` target path). */
export function resolveToCwd(filePath: string, cwd: string): string {
  return resolvePath(filePath, cwd);
}

export interface PathCandidate {
  readonly spelling: string;
  readonly absolutePath: string;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";

function variants(filePath: string): string[] {
  const decomposed = filePath.normalize("NFD");
  return [
    filePath,
    filePath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
    decomposed,
    filePath.replace(/'/g, "\u2019"),
    decomposed.replace(/'/g, "\u2019"),
  ];
}

function forms(targetPath: string): string[] {
  return [...variants(targetPath), ...variants(targetPath.replace(UNICODE_SPACES, " "))];
}

function urlForms(href: string): string[] {
  let url: URL;
  let names: string[][];
  try {
    url = new URL(href);
    names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
  } catch {
    return [];
  }
  const changed = new Set<string>();
  for (let form = 1; form < names[0].length; form++) {
    if (names.every((name) => name[form] === name[0])) continue;
    const varied = new URL(url);
    varied.pathname = names.map((name) => encodeURIComponent(name[form]).replace(/%3A/gi, ":")).join("/");
    changed.add(varied.href);
  }
  return [...changed];
}

function spellings(filePath: string): string[] {
  return filePath.startsWith("file://") ? [filePath, ...urlForms(filePath)] : forms(filePath);
}

/** Generate deduplicated path candidates trying written spelling first, then OS/Unicode variants. */
export function readCandidates(filePath: string, cwd: string): PathCandidate[] {
  const candidates = new Map<string, PathCandidate>();
  for (const spelling of spellings(filePath)) {
    const absolutePath = resolveToCwd(spelling, cwd);
    if (!candidates.has(absolutePath)) {
      candidates.set(absolutePath, { spelling, absolutePath });
    }
  }
  return [...candidates.values()];
}

export type PathProbe<T> = (absolutePath: string) => Promise<T | undefined> | T | undefined;

export type PathLookup<T> =
  | { readonly kind: "unchecked"; readonly candidate: PathCandidate }
  | { readonly kind: "found"; readonly candidate: PathCandidate; readonly answer: T }
  | { readonly kind: "missing"; readonly candidate: PathCandidate; readonly absence?: unknown }
  | { readonly kind: "failed"; readonly candidate: PathCandidate; readonly error: unknown };

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error("Operation aborted");
  }
}

export function isAbsence(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

export async function findExisting<T>(
  candidates: readonly PathCandidate[],
  probe: PathProbe<T>,
  signal?: AbortSignal,
): Promise<PathLookup<T>> {
  const [written] = candidates;
  if (candidates.length === 1) {
    return { kind: "unchecked", candidate: written };
  }
  let absence: unknown;
  for (const candidate of candidates) {
    throwIfAborted(signal);
    let answer: T | undefined;
    try {
      answer = await probe(candidate.absolutePath);
    } catch (error) {
      throwIfAborted(signal);
      if (!isAbsence(error)) {
        return { kind: "failed", candidate, error };
      }
      absence ??= error;
    }
    throwIfAborted(signal);
    if (answer !== undefined) {
      return { kind: "found", candidate, answer };
    }
  }
  return { kind: "missing", candidate: written, ...(absence === undefined ? {} : { absence }) };
}

export async function localEntry(absolutePath: string): Promise<"entry"> {
  await lstat(absolutePath);
  return "entry";
}

export function accessible(check: (absolutePath: string) => Promise<void>): PathProbe<"accessible"> {
  return async (absolutePath) => {
    await check(absolutePath);
    return "accessible" as const;
  };
}

export function existing(check: (absolutePath: string) => Promise<boolean> | boolean): PathProbe<"exists"> {
  return async (absolutePath) => ((await check(absolutePath)) ? "exists" : undefined);
}

export type FileLookup =
  | { readonly kind: "ok"; readonly candidate: PathCandidate }
  | { readonly kind: "failed"; readonly candidate: PathCandidate; readonly error: unknown };

export async function findFile(
  candidates: readonly PathCandidate[],
  accessCheck: (absolutePath: string) => Promise<void>,
  where: "local" | "custom",
  signal?: AbortSignal,
): Promise<FileLookup> {
  const lookup = await findExisting(candidates, where === "local" ? localEntry : accessible(accessCheck), signal);
  throwIfAborted(signal);
  if (lookup.kind === "failed") return lookup;
  if (lookup.kind === "missing") return { kind: "failed", candidate: lookup.candidate, error: lookup.absence };
  if (lookup.kind === "found" && lookup.answer === "accessible") return { kind: "ok", candidate: lookup.candidate };
  try {
    await accessCheck(lookup.candidate.absolutePath);
    return { kind: "ok", candidate: lookup.candidate };
  } catch (error) {
    return { kind: "failed", candidate: lookup.candidate, error };
  }
}

export function lookupFailure(candidate: PathCandidate, error: unknown): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(`Could not check ${candidate.absolutePath}: ${reason}`, { cause: error });
}

export function resolveReadPath(filePath: string, cwd: string): string {
  const candidates = readCandidates(filePath, cwd);
  const found = candidates.find((candidate) => {
    try {
      lstatSync(candidate.absolutePath);
      return true;
    } catch (error) {
      return !isAbsence(error);
    }
  });
  return (found ?? candidates[0]).absolutePath;
}
