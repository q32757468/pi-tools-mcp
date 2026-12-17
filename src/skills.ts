import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import ignoreModule from "ignore";
import { getAgentDir } from "./compat/pi-coding-agent.js";
import { createSyntheticSourceInfo } from "./tools/tool-wrapper.js";
import type { ToolSourceInfo } from "./types.js";
import { stripFrontmatter, parseFrontmatter } from "./utils/frontmatter.js";
import { getPathComparisonKey, resolvePath } from "./utils/path-utils.js";

type IgnoreInstance = ReturnType<typeof ignoreModule>;
const createIgnore =
  (ignoreModule as unknown as { default?: typeof ignoreModule }).default ?? ignoreModule;

const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const DEFAULT_MAX_DESCRIPTION_CHARS = 8000;
const DEFAULT_MAX_SUPPORT_FILES = 50;
const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"] as const;

export type SkillDiscoveryMode = "pi" | "agents";

export interface SkillFrontmatter {
  name?: string;
  description?: string;
  "disable-model-invocation"?: boolean;
  [key: string]: unknown;
}

export interface Skill {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  sourceInfo: ToolSourceInfo;
  disableModelInvocation: boolean;
}

export interface SkillDiagnostic {
  type: "warning" | "collision" | "error";
  message: string;
  path: string;
  collision?: {
    resourceType: "skill";
    name: string;
    winnerPath: string;
    loserPath: string;
  };
}

export interface LoadSkillsOptions {
  /** Working directory used for project-local skill discovery and relative paths. */
  cwd: string;
  /** Override Pi's agent config directory (defaults to PI_CODING_AGENT_DIR or ~/.pi/agent). */
  agentDir?: string;
  /** Override user home directory (defaults to os.homedir()). */
  homeDir?: string;
  /** Include Pi's default project and user skill directories. Default: true */
  includeDefaultPaths?: boolean;
  /** Include project-local (.pi/skills and ancestor .agents/skills) directories. Default: true */
  includeProjectSkills?: boolean;
  /** Highest-precedence explicit skill paths (e.g. CLI --skill). */
  cliSkillPaths?: string[];
  /** Additional configured skill paths (e.g. pi-mcp.config.json skills.paths). */
  skillPaths?: string[];
}

export interface LoadSkillsResult {
  skills: Skill[];
  diagnostics: SkillDiagnostic[];
}

export interface SupportFileListing {
  files: string[];
  totalCount: number;
  truncated: boolean;
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function canonicalizePath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function getResourcePathKey(targetPath: string): string {
  return getPathComparisonKey(canonicalizePath(targetPath));
}

function copyString(value: string): string {
  return ` ${value}`.slice(1);
}

function loadDirIgnore(dir: string): IgnoreInstance | undefined {
  let ig: IgnoreInstance | undefined;
  for (const filename of IGNORE_FILE_NAMES) {
    const ignorePath = path.join(dir, filename);
    if (!existsSync(ignorePath)) continue;
    try {
      const content = readFileSync(ignorePath, "utf-8");
      if (!ig) {
        ig = createIgnore();
      }
      ig.add(content);
    } catch {
      // Ignore unreadable ignore files
    }
  }
  return ig;
}

interface IgnoreLayer {
  baseDir: string;
  ig: IgnoreInstance;
}

function extendIgnoreChain(chain: readonly IgnoreLayer[], dir: string): readonly IgnoreLayer[] {
  const ig = loadDirIgnore(dir);
  return ig ? [...chain, { baseDir: dir, ig }] : chain;
}

function isPathIgnored(absPath: string, isDir: boolean, chain: readonly IgnoreLayer[]): boolean {
  for (let i = chain.length - 1; i >= 0; i--) {
    const layer = chain[i];
    const rel = toPosixPath(path.relative(layer.baseDir, absPath));
    if (!rel || rel === ".." || rel.startsWith("../")) continue;
    const checkPath = isDir ? `${rel}/` : rel;
    const result = layer.ig.test(checkPath);
    if (result.ignored) return true;
    if (result.unignored) return false;
  }
  return false;
}

function validateName(name: string): string[] {
  const errors: string[] = [];

  if (name.length > MAX_NAME_LENGTH) {
    errors.push(`name exceeds ${MAX_NAME_LENGTH} characters (${name.length})`);
  }

  if (!/^[a-z0-9-]+$/.test(name)) {
    errors.push("name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)");
  }

  if (name.startsWith("-") || name.endsWith("-")) {
    errors.push("name must not start or end with a hyphen");
  }

  if (name.includes("--")) {
    errors.push("name must not contain consecutive hyphens");
  }

  return errors;
}

function validateDescription(description: unknown): string[] {
  const errors: string[] = [];

  if (typeof description !== "string" || description.trim() === "") {
    errors.push("description is required");
  } else if (description.length > MAX_DESCRIPTION_LENGTH) {
    errors.push(`description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`);
  }

  return errors;
}

function createSkillSourceInfo(filePath: string, baseDir: string, source: "user" | "project" | "path"): ToolSourceInfo {
  switch (source) {
    case "user":
      return createSyntheticSourceInfo(filePath, {
        source: "local",
        scope: "user",
        origin: "top-level",
        baseDir,
      });
    case "project":
      return createSyntheticSourceInfo(filePath, {
        source: "local",
        scope: "project",
        origin: "top-level",
        baseDir,
      });
    case "path":
      return createSyntheticSourceInfo(filePath, {
        source: "local",
        origin: "top-level",
        baseDir,
      });
  }
}

function loadSkillFromFile(
  filePath: string,
  source: "user" | "project" | "path",
): { skill: Skill | null; diagnostics: SkillDiagnostic[] } {
  const diagnostics: SkillDiagnostic[] = [];
  const isDeclaredSkill = path.basename(filePath) === "SKILL.md";

  let rawContent: string;
  try {
    rawContent = readFileSync(filePath, "utf-8");
  } catch (error) {
    const message = error instanceof Error ? error.message : "failed to read skill file";
    diagnostics.push({ type: "warning", message, path: filePath });
    return { skill: null, diagnostics };
  }

  let frontmatter: SkillFrontmatter;
  try {
    ({ frontmatter } = parseFrontmatter<SkillFrontmatter>(rawContent));
  } catch (error) {
    if (isDeclaredSkill) {
      const message = error instanceof Error ? error.message : "failed to parse skill file";
      diagnostics.push({ type: "warning", message, path: filePath });
    }
    return { skill: null, diagnostics };
  }

  const description = frontmatter.description;
  const hasDescription = typeof description === "string" && description.trim() !== "";
  if (!isDeclaredSkill && !hasDescription) {
    return { skill: null, diagnostics };
  }

  const skillDir = path.dirname(filePath);
  const parentDirName = path.basename(skillDir);

  for (const error of validateDescription(description)) {
    diagnostics.push({ type: "warning", message: error, path: filePath });
  }

  const frontmatterName = typeof frontmatter.name === "string" && frontmatter.name.trim() !== ""
    ? frontmatter.name
    : undefined;
  const name = frontmatterName || parentDirName;

  for (const error of validateName(name)) {
    diagnostics.push({ type: "warning", message: error, path: filePath });
  }

  if (!hasDescription) {
    return { skill: null, diagnostics };
  }

  return {
    skill: {
      name: copyString(name),
      description: copyString(description),
      filePath,
      baseDir: skillDir,
      sourceInfo: createSkillSourceInfo(filePath, skillDir, source),
      disableModelInvocation: frontmatter["disable-model-invocation"] === true,
    },
    diagnostics,
  };
}

function loadSkillsFromDirInternal(
  dir: string,
  source: "user" | "project" | "path",
  mode: SkillDiscoveryMode,
  isRoot: boolean,
  ignoreChain: readonly IgnoreLayer[] = [],
  visitedDirs?: Set<string>,
): LoadSkillsResult {
  const skills: Skill[] = [];
  const diagnostics: SkillDiagnostic[] = [];

  if (!existsSync(dir)) {
    return { skills, diagnostics };
  }

  const dirKey = getResourcePathKey(dir);
  const seenDirs = visitedDirs ?? new Set<string>();
  if (seenDirs.has(dirKey)) {
    return { skills, diagnostics };
  }
  seenDirs.add(dirKey);

  const nextChain = extendIgnoreChain(ignoreChain, dir);

  try {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name !== "SKILL.md") {
        continue;
      }

      const fullPath = path.join(dir, entry.name);
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          isFile = statSync(fullPath).isFile();
        } catch {
          continue;
        }
      }

      if (!isFile || isPathIgnored(fullPath, false, nextChain)) {
        continue;
      }

      const result = loadSkillFromFile(fullPath, source);
      if (result.skill) {
        skills.push(result.skill);
      }
      diagnostics.push(...result.diagnostics);
      return { skills, diagnostics };
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") {
        continue;
      }

      const fullPath = path.join(dir, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const stats = statSync(fullPath);
          isDirectory = stats.isDirectory();
          isFile = stats.isFile();
        } catch {
          continue;
        }
      }

      if (isPathIgnored(fullPath, isDirectory, nextChain)) {
        continue;
      }

      if (isDirectory) {
        const subResult = loadSkillsFromDirInternal(fullPath, source, mode, false, nextChain, seenDirs);
        skills.push(...subResult.skills);
        diagnostics.push(...subResult.diagnostics);
        continue;
      }

      const shouldIncludeMarkdown =
        isFile &&
        entry.name.endsWith(".md") &&
        ((mode === "pi" && isRoot) || (mode === "agents" && !isRoot));
      if (!shouldIncludeMarkdown) {
        continue;
      }

      const result = loadSkillFromFile(fullPath, source);
      if (result.skill) {
        skills.push(result.skill);
      }
      diagnostics.push(...result.diagnostics);
    }
  } catch {
    // Ignore unreadable directories
  }

  return { skills, diagnostics };
}

function findGitRepoRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  while (true) {
    if (existsSync(path.join(dir, ".git"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

function collectAncestorAgentsSkillDirs(startDir: string): string[] {
  const skillDirs: string[] = [];
  const resolvedStartDir = path.resolve(startDir);
  const gitRepoRoot = findGitRepoRoot(resolvedStartDir);

  let dir = resolvedStartDir;
  while (true) {
    skillDirs.push(path.join(dir, ".agents", "skills"));
    if (gitRepoRoot && getPathComparisonKey(dir) === getPathComparisonKey(gitRepoRoot)) {
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  return skillDirs;
}

/**
 * Load skills from Pi's official project/user directories and optional explicit paths.
 * Precedence (first-wins):
 *   1. CLI explicit paths (`cliSkillPaths`)
 *   2. Project `.pi/skills` & ancestor `.agents/skills` (up to git repo root)
 *   3. User `~/.pi/agent/skills` (or `PI_CODING_AGENT_DIR/skills`) & `~/.agents/skills`
 *   4. Configured explicit paths (`skillPaths`)
 */
export function loadSkills(options: LoadSkillsOptions): LoadSkillsResult {
  const homeDir = options.homeDir ?? homedir();
  const defaultAgentDir = options.homeDir !== undefined ? path.join(homeDir, ".pi", "agent") : getAgentDir();
  const resolvedCwd = resolvePath(options.cwd, process.cwd(), { homeDir });
  const resolvedAgentDir = resolvePath(options.agentDir ?? defaultAgentDir, process.cwd(), { homeDir });
  const includeDefaultPaths = options.includeDefaultPaths ?? true;
  const includeProjectSkills = options.includeProjectSkills ?? true;

  const skillMap = new Map<string, Skill>();
  const realPathSet = new Set<string>();
  const allDiagnostics: SkillDiagnostic[] = [];
  const collisionDiagnostics: SkillDiagnostic[] = [];

  const addSkills = (result: LoadSkillsResult) => {
    allDiagnostics.push(...result.diagnostics);
    for (const skill of result.skills) {
      const realPath = getResourcePathKey(skill.filePath);
      if (realPathSet.has(realPath)) {
        continue;
      }

      const existing = skillMap.get(skill.name);
      if (existing) {
        collisionDiagnostics.push({
          type: "collision",
          message: `name "${skill.name}" collision`,
          path: skill.filePath,
          collision: {
            resourceType: "skill",
            name: skill.name,
            winnerPath: existing.filePath,
            loserPath: skill.filePath,
          },
        });
      } else {
        skillMap.set(skill.name, skill);
        realPathSet.add(realPath);
      }
    }
  };

  const addExplicitPaths = (paths: string[] | undefined) => {
    if (!paths || paths.length === 0) return;
    for (const rawPath of paths) {
      const trimmed = rawPath.trim();
      if (!trimmed) continue;
      const resolvedPath = resolvePath(trimmed, resolvedCwd, { trim: true, homeDir });
      if (!existsSync(resolvedPath)) {
        allDiagnostics.push({ type: "warning", message: "skill path does not exist", path: resolvedPath });
        continue;
      }

      try {
        const stats = statSync(resolvedPath);
        if (stats.isDirectory()) {
          addSkills(loadSkillsFromDirInternal(resolvedPath, "path", "pi", true));
        } else if (stats.isFile() && resolvedPath.endsWith(".md")) {
          const result = loadSkillFromFile(resolvedPath, "path");
          if (result.skill) {
            addSkills({ skills: [result.skill], diagnostics: result.diagnostics });
          } else {
            allDiagnostics.push(...result.diagnostics);
          }
        } else {
          allDiagnostics.push({ type: "warning", message: "skill path is not a markdown file", path: resolvedPath });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "failed to read skill path";
        allDiagnostics.push({ type: "warning", message, path: resolvedPath });
      }
    }
  };

  addExplicitPaths(options.cliSkillPaths);

  if (includeDefaultPaths) {
    const userPiSkillsDir = path.join(resolvedAgentDir, "skills");
    const userAgentsSkillsDir = path.join(homeDir, ".agents", "skills");
    const userAgentsKey = getResourcePathKey(userAgentsSkillsDir);

    if (includeProjectSkills) {
      const projectPiSkillsDir = path.join(resolvedCwd, ".pi", "skills");
      addSkills(loadSkillsFromDirInternal(projectPiSkillsDir, "project", "pi", true));

      for (const agentsSkillsDir of collectAncestorAgentsSkillDirs(resolvedCwd)) {
        if (getResourcePathKey(agentsSkillsDir) === userAgentsKey) {
          continue;
        }
        addSkills(loadSkillsFromDirInternal(agentsSkillsDir, "project", "agents", true));
      }
    }

    addSkills(loadSkillsFromDirInternal(userPiSkillsDir, "user", "pi", true));
    addSkills(loadSkillsFromDirInternal(userAgentsSkillsDir, "user", "agents", true));
  }

  addExplicitPaths(options.skillPaths);

  return {
    skills: Array.from(skillMap.values()),
    diagnostics: [...allDiagnostics, ...collisionDiagnostics],
  };
}

/** Read a skill's Markdown file and return its body with YAML frontmatter stripped. */
export function loadSkillBody(skill: Skill): string {
  const raw = readFileSync(skill.filePath, "utf-8");
  return stripFrontmatter(raw);
}

/** List bundled supporting files for directory-based skills (`SKILL.md`). */
export function listSkillSupportFiles(skill: Skill, maxFiles: number = DEFAULT_MAX_SUPPORT_FILES): SupportFileListing {
  if (path.basename(skill.filePath) !== "SKILL.md" || maxFiles <= 0 || !existsSync(skill.baseDir)) {
    return { files: [], totalCount: 0, truncated: false };
  }

  const files: string[] = [];
  let totalCount = 0;
  const visitedDirs = new Set<string>();

  const walk = (dir: string, ignoreChain: readonly IgnoreLayer[]) => {
    const dirKey = getResourcePathKey(dir);
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);

    const nextChain = extendIgnoreChain(ignoreChain, dir);

    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") {
        continue;
      }

      const fullPath = path.join(dir, entry.name);
      if (dir === skill.baseDir && entry.name === "SKILL.md") {
        continue;
      }

      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const stats = statSync(fullPath);
          isDirectory = stats.isDirectory();
          isFile = stats.isFile();
        } catch {
          continue;
        }
      }

      if (isPathIgnored(fullPath, isDirectory, nextChain)) {
        continue;
      }

      if (isDirectory) {
        walk(fullPath, nextChain);
      } else if (isFile) {
        totalCount++;
        if (files.length < maxFiles) {
          files.push(toPosixPath(path.relative(skill.baseDir, fullPath)));
        }
      }
    }
  };

  walk(skill.baseDir, []);

  return {
    files,
    totalCount,
    truncated: totalCount > files.length,
  };
}

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Format a compact `<available_skills>` catalog embedded in the `skill` tool's description.
 * Excludes skills with `disableModelInvocation: true`, matching official Pi's prompt injection.
 */
export function buildSkillToolDescription(
  skills: Skill[],
  maxDescriptionChars: number = DEFAULT_MAX_DESCRIPTION_CHARS,
): string {
  const visibleSkills = skills.filter((s) => !s.disableModelInvocation);
  const baseIntro =
    "Load a Pi skill's specialized instructions and supporting file paths by name. " +
    'Use this when a task matches a skill\'s description, or omit "name" to list all available skills.';

  if (visibleSkills.length === 0) {
    return `${baseIntro}\n\nNo model-invocable skills are currently discovered. Call without "name" to rescan or list skills.`;
  }

  const headerLines = [
    baseIntro,
    "",
    "The following skills provide specialized instructions for specific tasks.",
    "Resolve relative paths against the skill's base directory (parent of SKILL.md).",
    "",
    "<available_skills>",
  ];
  const closingTag = "</available_skills>";
  const header = headerLines.join("\n");

  const formatOmissionNotice = (shownCount: number, totalCount: number): string => {
    const omittedCount = totalCount - shownCount;
    return `Showing ${shownCount} of ${totalCount} skills (${omittedCount} omitted due to description limit). Call skill without "name" to list all skills.`;
  };

  const skillBlocks: string[] = [];
  let currentLength = header.length + 1 + closingTag.length;
  let omittedCount = 0;

  for (let i = 0; i < visibleSkills.length; i++) {
    const skill = visibleSkills[i];
    const block = [
      "  <skill>",
      `    <name>${escapeXml(skill.name)}</name>`,
      `    <description>${escapeXml(skill.description)}</description>`,
      "  </skill>",
    ].join("\n");

    const isLast = i === visibleSkills.length - 1;
    const reserveForNote = isLast ? 0 : 1 + formatOmissionNotice(i + 1, visibleSkills.length).length;
    if (currentLength + 1 + block.length + reserveForNote > maxDescriptionChars) {
      omittedCount = visibleSkills.length - i;
      break;
    }

    skillBlocks.push(block);
    currentLength += 1 + block.length;
  }

  if (skillBlocks.length === 0) {
    return `${baseIntro}\n\n${formatOmissionNotice(0, visibleSkills.length)}`;
  }

  const lines = [header, ...skillBlocks, closingTag];
  if (omittedCount > 0) {
    lines.push(formatOmissionNotice(skillBlocks.length, visibleSkills.length));
  }
  return lines.join("\n");
}
