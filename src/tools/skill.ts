import path from "node:path";
import { Type, type Static } from "typebox";
import {
  buildSkillToolDescription,
  escapeXml,
  listSkillSupportFiles,
  loadSkillBody,
  loadSkills,
  type LoadSkillsResult,
  type Skill,
} from "../skills.js";
import type { ToolDefinition } from "../types.js";
import { wrapToolDefinition } from "./tool-wrapper.js";

export const skillSchema = Type.Object({
  name: Type.Optional(
    Type.String({
      description: "Name of the skill to load. Omit to list all available skills.",
    }),
  ),
});

export type SkillToolInput = Static<typeof skillSchema>;

export interface SkillToolDetails {
  action: "list" | "load";
  name?: string;
  filePath?: string;
  baseDir?: string;
  count?: number;
  supportFilesCount?: number;
  found?: boolean;
}

export interface SkillToolOptions {
  agentDir?: string;
  homeDir?: string;
  includeDefaultPaths?: boolean;
  includeProjectSkills?: boolean;
  cliSkillPaths?: string[];
  skillPaths?: string[];
  maxDescriptionChars?: number;
  maxSupportFiles?: number;
  initialSkills?: Skill[];
  onSkillsLoaded?: (result: LoadSkillsResult) => void;
}

function formatSkillListResult(skills: Skill[]): string {
  const visible = skills.filter((s) => !s.disableModelInvocation);
  if (visible.length === 0) {
    return "No model-invocable skills are currently available.";
  }

  const lines = [
    "Available skills:",
    "",
    "<available_skills>",
  ];
  for (const skill of visible) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

function formatLoadedSkill(skill: Skill, body: string, maxSupportFiles?: number): { text: string; supportFilesCount: number } {
  const sections: string[] = [];
  const innerLines = [`References are relative to ${skill.baseDir}.`];
  if (body.length > 0) {
    innerLines.push("", body);
  }
  sections.push(
    `<skill name="${escapeXml(skill.name)}" location="${escapeXml(skill.filePath)}">\n${innerLines.join("\n")}\n</skill>`,
  );

  const support = listSkillSupportFiles(skill, maxSupportFiles);
  if (support.files.length > 0) {
    const fileLines = [
      `<skill_files baseDir="${escapeXml(skill.baseDir)}">`,
      ...support.files.map((relPath) => `- ${relPath}`),
    ];
    if (support.truncated) {
      const remaining = support.totalCount - support.files.length;
      fileLines.push(
        `... (${remaining} more files in ${skill.baseDir}; use ls or find with that path to inspect more)`,
      );
    }
    fileLines.push("</skill_files>");
    sections.push(fileLines.join("\n"));
  }

  return {
    text: sections.join("\n\n"),
    supportFilesCount: support.totalCount,
  };
}

export function createSkillToolDefinition(
  cwd: string,
  options: SkillToolOptions = {},
): ToolDefinition<typeof skillSchema, SkillToolDetails> {
  const loadCurrentSkills = (effectiveCwd: string): LoadSkillsResult => {
    const result = loadSkills({
      cwd: effectiveCwd,
      agentDir: options.agentDir,
      homeDir: options.homeDir,
      includeDefaultPaths: options.includeDefaultPaths,
      includeProjectSkills: options.includeProjectSkills,
      cliSkillPaths: options.cliSkillPaths,
      skillPaths: options.skillPaths,
    });
    options.onSkillsLoaded?.(result);
    return result;
  };

  const initialSkills = options.initialSkills ?? loadSkills({
    cwd,
    agentDir: options.agentDir,
    homeDir: options.homeDir,
    includeDefaultPaths: options.includeDefaultPaths,
    includeProjectSkills: options.includeProjectSkills,
    cliSkillPaths: options.cliSkillPaths,
    skillPaths: options.skillPaths,
  }).skills;

  return {
    name: "skill",
    label: "skill",
    description: buildSkillToolDescription(initialSkills, options.maxDescriptionChars),
    promptSnippet: "Load a Pi skill's specialized instructions and supporting file paths",
    parameters: skillSchema,
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        throw new Error("Operation aborted");
      }

      const effectiveCwd = path.resolve(ctx?.cwd || cwd);
      const loaded = loadCurrentSkills(effectiveCwd);
      const requestedName = typeof params.name === "string" ? params.name.trim() : "";

      if (!requestedName) {
        const visibleCount = loaded.skills.filter((s) => !s.disableModelInvocation).length;
        return {
          content: [{ type: "text", text: formatSkillListResult(loaded.skills) }],
          details: { action: "list", count: visibleCount },
        };
      }

      const skill = loaded.skills.find((s) => s.name === requestedName);
      if (!skill) {
        const availableNames = loaded.skills.filter((s) => !s.disableModelInvocation).map((s) => s.name);
        const hint =
          availableNames.length > 0
            ? ` Available skills: ${availableNames.join(", ")}`
            : " No model-invocable skills are currently available.";
        return {
          content: [{ type: "text", text: `Skill "${requestedName}" not found.${hint}` }],
          details: { action: "load", name: requestedName, found: false },
          isError: true,
        };
      }

      if (signal?.aborted) {
        throw new Error("Operation aborted");
      }

      let body: string;
      try {
        body = loadSkillBody(skill);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Failed to read skill "${skill.name}" at ${skill.filePath}: ${message}` }],
          details: { action: "load", name: skill.name, filePath: skill.filePath, baseDir: skill.baseDir, found: false },
          isError: true,
        };
      }

      const formatted = formatLoadedSkill(skill, body, options.maxSupportFiles);
      return {
        content: [{ type: "text", text: formatted.text }],
        details: {
          action: "load",
          name: skill.name,
          filePath: skill.filePath,
          baseDir: skill.baseDir,
          supportFilesCount: formatted.supportFilesCount,
          found: true,
        },
      };
    },
  };
}

export function createSkillTool(cwd: string, options?: SkillToolOptions) {
  return wrapToolDefinition(createSkillToolDefinition(cwd, options));
}
