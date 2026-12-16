import { win32 } from "node:path";
import { cacheShellConfig, getPowerShellConfig, getShellEnv, type ShellConfig } from "../utils/shell.js";
import {
  type BashOperations,
  type BashSpawnContext,
  type BashSpawnHook,
  type BashToolDetails,
  type BashToolInput,
  type BashToolOptions,
  createLocalShellOperations,
  createShellToolDefinition,
  type ShellToolConfig,
} from "./shell-helpers.js";
import { wrapToolDefinition } from "./tool-wrapper.js";

const UTF8_OUTPUT_PREFIX = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";
const WINDOWS_POWERSHELL_EXIT_SUFFIX =
  '\n;\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1';

export type PowerShellOperations = BashOperations;
export type PowerShellSpawnContext = BashSpawnContext;
export type PowerShellSpawnHook = BashSpawnHook;
export type PowerShellToolDetails = BashToolDetails;
export type PowerShellToolInput = BashToolInput;

export type PowerShellToolOptions = Pick<BashToolOptions, "operations" | "exposeSessionEnvironment" | "spawnHook">;

export interface LocalPowerShellOperationsOptions {
  /** @internal Optional shell config resolver override used by tests instead of ESM module mocks. */
  resolveShellConfig?: () => ShellConfig;
}

export function createLocalPowerShellOperations(localOptions?: LocalPowerShellOperationsOptions): PowerShellOperations {
  const resolveShellConfig = cacheShellConfig(localOptions?.resolveShellConfig ?? getPowerShellConfig);
  return {
    exec: async (command, cwd, options) => {
      const shellConfig = resolveShellConfig();
      const suffix =
        win32.basename(shellConfig.shell).toLowerCase() === "powershell.exe" && !command.endsWith("`")
          ? WINDOWS_POWERSHELL_EXIT_SUFFIX
          : "";
      const env = options.env ?? getShellEnv();
      return createLocalShellOperations("PowerShell", () => shellConfig).exec(
        `${UTF8_OUTPUT_PREFIX}${command}${suffix}`,
        cwd,
        { ...options, env: { ...env, POWERSHELL_TELEMETRY_OPTOUT: env.POWERSHELL_TELEMETRY_OPTOUT ?? "1" } },
      );
    },
  };
}

const powershellToolConfig: ShellToolConfig = {
  name: "powershell",
  label: "powershell",
  shellName: "PowerShell",
  promptSnippet: "Execute PowerShell commands",
  promptGuidelines: ["You can inspect PI_* environment variables for current model and session details."],
  tempFilePrefix: "pi-powershell",
};

export function createPowerShellToolDefinition(cwd: string, options?: PowerShellToolOptions) {
  return createShellToolDefinition(cwd, powershellToolConfig, {
    ...options,
    operations: options?.operations ?? createLocalPowerShellOperations(),
  });
}

export function createPowerShellTool(cwd: string, options?: PowerShellToolOptions) {
  const definition = createPowerShellToolDefinition(cwd, options);
  const tool = wrapToolDefinition(definition);
  Object.assign(tool, {
    promptSnippet: definition.promptSnippet,
    promptGuidelines: definition.promptGuidelines,
  });
  return tool;
}
