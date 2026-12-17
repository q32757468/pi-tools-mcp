export {
  type BashOperations,
  type BashSpawnContext,
  type BashSpawnHook,
  type BashToolDetails,
  type BashToolInput,
  type BashToolOptions,
  type BashToolOutput,
  createBashTool,
  createBashToolDefinition,
  createLocalBashOperations,
} from "./bash.js";
export {
  type EditOperations,
  type EditToolDetails,
  type EditToolInput,
  type EditToolOptions,
  createEditTool,
  createEditToolDefinition,
} from "./edit.js";
export {
  type FindOperations,
  type FindToolDetails,
  type FindToolInput,
  type FindToolOptions,
  createFindTool,
  createFindToolDefinition,
  relativizeFindResultPath,
} from "./find.js";
export {
  type GrepOperations,
  type GrepToolDetails,
  type GrepToolInput,
  type GrepToolOptions,
  createGrepTool,
  createGrepToolDefinition,
} from "./grep.js";
export {
  type LsOperations,
  type LsToolDetails,
  type LsToolInput,
  type LsToolOptions,
  createLsTool,
  createLsToolDefinition,
} from "./ls.js";
export {
  type PowerShellOperations,
  type PowerShellSpawnContext,
  type PowerShellSpawnHook,
  type PowerShellToolDetails,
  type PowerShellToolInput,
  type PowerShellToolOptions,
  createLocalPowerShellOperations,
  createPowerShellTool,
  createPowerShellToolDefinition,
} from "./powershell.js";
export {
  type ReadOperations,
  type ReadToolDetails,
  type ReadToolInput,
  type ReadToolOptions,
  createReadTool,
  createReadToolDefinition,
} from "./read.js";
export {
  type SkillToolDetails,
  type SkillToolInput,
  type SkillToolOptions,
  createSkillTool,
  createSkillToolDefinition,
} from "./skill.js";
export {
  createSyntheticSourceInfo,
  defineTool,
  wrapToolDefinition,
  wrapToolDefinitions,
} from "./tool-wrapper.js";
export {
  type WriteOperations,
  type WriteToolInput,
  type WriteToolOptions,
  createWriteTool,
  createWriteToolDefinition,
} from "./write.js";

import { createBashTool } from "./bash.js";
import { createEditTool } from "./edit.js";
import { createFindTool } from "./find.js";
import { createGrepTool } from "./grep.js";
import { createLsTool } from "./ls.js";
import { createReadTool } from "./read.js";
import { createWriteTool } from "./write.js";

export const allToolNames = new Set([
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "skill",
]);

export function createCodingTools(cwd: string) {
  return [createReadTool(cwd), createBashTool(cwd), createEditTool(cwd), createWriteTool(cwd)];
}

export function createReadOnlyTools(cwd: string) {
  return [createReadTool(cwd), createGrepTool(cwd), createFindTool(cwd), createLsTool(cwd)];
}
