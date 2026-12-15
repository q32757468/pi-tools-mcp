import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { constants as osConstants } from "node:os";
import { Type, type Static } from "typebox";
import type { ExtensionContext, ToolDefinition } from "../types.js";
import { OutputAccumulator, type OutputSnapshot } from "../utils/output-accumulator.js";
import { checkLocalFileAccess } from "../utils/path-utils.js";
import {
  getShellEnv,
  killProcessTree,
  SHELL_COMMAND_ENV_VAR,
  type ShellConfig,
  trackDetachedChildPid,
  untrackDetachedChildPid,
  waitForChildProcess,
} from "../utils/shell.js";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult } from "../utils/truncate.js";

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
const BASH_UPDATE_THROTTLE_MS = 100;

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  const timeoutMs = timeout * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  }
  return timeoutMs;
}

export const bashSchema = Type.Object({
  command: Type.String({ description: "Shell command to execute" }),
  timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
});

export type BashToolInput = Static<typeof bashSchema>;

const bashOutputSchema = Type.Object({
  output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
  truncated: Type.Boolean(),
  full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
  full_output_error: Type.Optional(
    Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" }),
  ),
  exit_code: Type.Number(),
  wall_time_seconds: Type.Number(),
});

export type BashToolOutput = Static<typeof bashOutputSchema>;

export interface BashToolDetails {
  truncation?: TruncationResult;
  fullOutputPath?: string;
  fullOutputError?: string;
}

export interface BashOperations {
  exec: (
    command: string,
    cwd: string,
    options: {
      onData: (data: Buffer) => void;
      signal?: AbortSignal;
      timeout?: number;
      env?: NodeJS.ProcessEnv;
    },
  ) => Promise<{ exitCode: number | null }>;
}

export interface BashSpawnContext {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

export interface BashToolOptions {
  operations?: BashOperations;
  commandPrefix?: string;
  shellPath?: string;
  exposeSessionEnvironment?: boolean;
  spawnHook?: BashSpawnHook;
}

export interface ShellToolConfig {
  name: string;
  label: string;
  shellName: string;
  promptSnippet: string;
  promptGuidelines?: readonly string[];
  tempFilePrefix: string;
}

class ShellTimeoutError extends Error {
  readonly shellExit: { exitCode: number; afterSeconds: number } | undefined;

  constructor(timeout: number | undefined, shellExit: { exitCode: number; afterSeconds: number } | undefined) {
    super(`timeout:${timeout}`);
    this.shellExit = shellExit;
  }
}

export function createLocalShellOperations(shellName: string, resolveShellConfig: () => ShellConfig): BashOperations {
  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      const timeoutMs = resolveTimeoutMs(timeout);
      if (signal?.aborted) {
        throw new Error("aborted");
      }
      const shellConfig = resolveShellConfig();
      try {
        await checkLocalFileAccess(cwd, constants.F_OK);
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute ${shellName} commands.`);
      }

      const transport = shellConfig.commandTransport ?? "argv";
      const commandFromStdin = transport === "stdin";
      const shellEnv = env ?? getShellEnv();
      const child = spawn(
        shellConfig.shell,
        transport === "argv" ? [...shellConfig.args, command] : shellConfig.args,
        {
          cwd,
          detached: process.platform !== "win32",
          env: transport === "env" ? { ...shellEnv, [SHELL_COMMAND_ENV_VAR]: command } : shellEnv,
          stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );

      if (commandFromStdin) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(command);
      }
      if (child.pid) trackDetachedChildPid(child.pid);

      const startedAt = performance.now();
      let shellExitedAfterMs: number | undefined;
      child.once("exit", () => {
        shellExitedAfterMs = performance.now() - startedAt;
      });

      let timedOut = false;
      let exitedBeforeDeadlineAfterMs: number | undefined;
      let timeoutHandle: NodeJS.Timeout | undefined;
      const onAbort = () => {
        if (child.pid) killProcessTree(child.pid);
      };

      try {
        if (timeoutMs !== undefined) {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            exitedBeforeDeadlineAfterMs = shellExitedAfterMs;
            if (child.pid) killProcessTree(child.pid);
          }, timeoutMs);
        }

        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);

        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }

        const exitCode = await waitForChildProcess(child);
        if (signal?.aborted) {
          throw new Error("aborted");
        }

        const signalCode = child.signalCode;
        const resolvedExitCode = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
        if (timedOut) {
          throw new ShellTimeoutError(
            timeout,
            exitedBeforeDeadlineAfterMs !== undefined
              ? { exitCode: resolvedExitCode, afterSeconds: Math.round(exitedBeforeDeadlineAfterMs / 100) / 10 }
              : undefined,
          );
        }
        return { exitCode: resolvedExitCode };
      } finally {
        if (child.pid) untrackDetachedChildPid(child.pid);
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

function resolveSpawnContext(
  command: string,
  cwd: string,
  spawnHook: BashSpawnHook | undefined,
  exposeSessionEnvironment: boolean,
  ctx: ExtensionContext | undefined,
): BashSpawnContext {
  const env = { ...getShellEnv() };
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;

  if (exposeSessionEnvironment && ctx) {
    const model = ctx.model;
    if (model) {
      env.PI_PROVIDER = model.provider;
      env.PI_MODEL = model.id;
      env.PI_CONTEXT_WINDOW = String(model.contextWindow);
    }
    if (ctx.thinkingLevel) {
      env.PI_REASONING_LEVEL = ctx.thinkingLevel;
    }
  }

  const baseContext: BashSpawnContext = { command, cwd, env };
  return spawnHook ? spawnHook(baseContext) : baseContext;
}

function outputFileDetails(snapshot: OutputSnapshot): Pick<BashToolDetails, "fullOutputPath" | "fullOutputError"> {
  const file = snapshot.fullOutputFile;
  if (file === undefined) return {};
  return file.kind === "saved" ? { fullOutputPath: file.path } : { fullOutputError: file.error };
}

export function createShellToolDefinition(
  cwd: string,
  config: ShellToolConfig,
  options: BashToolOptions & { operations: BashOperations },
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined> {
  const ops = options.operations;
  const commandPrefix = options.commandPrefix;
  const exposeSessionEnvironment = options.exposeSessionEnvironment ?? true;
  const spawnHook = options.spawnHook;

  return {
    name: config.name,
    label: config.label,
    description: `Execute a ${config.shellName} command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.`,
    promptSnippet: config.promptSnippet,
    promptGuidelines: exposeSessionEnvironment && config.promptGuidelines ? [...config.promptGuidelines] : undefined,
    parameters: bashSchema,
    outputSchema: bashOutputSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const resolvedCommand = commandPrefix ? `${commandPrefix}\n${params.command}` : params.command;
      const spawnContext = resolveSpawnContext(
        resolvedCommand,
        ctx?.cwd || cwd,
        spawnHook,
        exposeSessionEnvironment,
        ctx,
      );
      const output = new OutputAccumulator({ tempFilePrefix: config.tempFilePrefix });
      let acceptingOutput = true;
      let updateTimer: NodeJS.Timeout | undefined;
      let updateDirty = false;
      let lastUpdateAt = 0;

      const emitOutputUpdate = () => {
        if (!onUpdate || !updateDirty) return;
        updateDirty = false;
        lastUpdateAt = Date.now();
        const snapshot = output.snapshot({ persistIfTruncated: true });
        onUpdate({
          content: [{ type: "text", text: snapshot.content || "" }],
          details: {
            truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
            ...outputFileDetails(snapshot),
          },
        });
      };

      const clearUpdateTimer = () => {
        if (updateTimer) {
          clearTimeout(updateTimer);
          updateTimer = undefined;
        }
      };

      const scheduleOutputUpdate = () => {
        if (!onUpdate) return;
        updateDirty = true;
        const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
        if (delay <= 0) {
          clearUpdateTimer();
          emitOutputUpdate();
          return;
        }
        updateTimer ??= setTimeout(() => {
          updateTimer = undefined;
          emitOutputUpdate();
        }, delay);
      };

      if (onUpdate) {
        onUpdate({ content: [], details: undefined });
      }

      const handleData = (data: Buffer) => {
        if (!acceptingOutput) return;
        output.append(data);
        scheduleOutputUpdate();
      };

      const finishOutput = async () => {
        acceptingOutput = false;
        output.finish();
        clearUpdateTimer();
        emitOutputUpdate();
        await output.closeTempFile();
        return output.snapshot({ persistIfTruncated: true });
      };

      const formatOutput = (snapshot: OutputSnapshot, emptyText = "(no output)") => {
        const truncation = snapshot.truncation;
        let text = snapshot.content || emptyText;
        let details: BashToolDetails | undefined;
        if (truncation.truncated) {
          details = { truncation, ...outputFileDetails(snapshot) };
          const file = snapshot.fullOutputFile;
          const fullOutput =
            file?.kind === "failed"
              ? `Could not save the full output: ${file.error}`
              : `Full output: ${file?.path}`;
          const startLine = truncation.totalLines - truncation.outputLines + 1;
          const endLine = truncation.totalLines;
          if (truncation.lastLinePartial) {
            const lastLineSize = formatSize(output.getLastLineBytes());
            text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${startLine} (line is ${lastLineSize}). ${fullOutput}]`;
          } else if (truncation.truncatedBy === "lines") {
            text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutput}]`;
          } else {
            text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${fullOutput}]`;
          }
        }
        return { text, details };
      };

      const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
      const startedAt = performance.now();

      try {
        let exitCode: number | null;
        try {
          const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
            onData: handleData,
            signal,
            timeout: params.timeout,
            env: spawnContext.env,
          });
          exitCode = result.exitCode;
        } catch (err) {
          const snapshot = await finishOutput();
          const { text } = formatOutput(snapshot, "");
          if (err instanceof Error && err.message === "aborted") {
            throw new Error(appendStatus(text, "Command aborted"));
          }
          if (err instanceof Error && err.message.startsWith("timeout:")) {
            const timeoutSecs = err.message.split(":")[1];
            let status = `Command timed out after ${timeoutSecs} seconds`;
            if (err instanceof ShellTimeoutError && err.shellExit) {
              status += `. The shell exited with code ${err.shellExit.exitCode} after ${err.shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
            }
            throw new Error(appendStatus(text, status));
          }
          throw err;
        }

        const snapshot = await finishOutput();
        const { text: outputText, details } = formatOutput(snapshot);
        if (exitCode === null) {
          throw new Error(appendStatus(outputText, "Command terminated without an exit code"));
        }

        const wallTimeSeconds = Math.round((performance.now() - startedAt) / 100) / 10;
        const fullOutput = await output.readFullOutput(STRUCTURED_OUTPUT_MAX_BYTES);
        const structuredContent: BashToolOutput = {
          output: fullOutput.content,
          truncated: fullOutput.truncated,
          ...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "saved"
            ? { full_output_path: snapshot.fullOutputFile.path }
            : {}),
          ...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "failed"
            ? { full_output_error: snapshot.fullOutputFile.error }
            : {}),
          exit_code: exitCode,
          wall_time_seconds: wallTimeSeconds,
        };

        if (exitCode !== 0) {
          return {
            content: [{ type: "text", text: appendStatus(outputText, `Command exited with code ${exitCode}`) }],
            details,
            structuredContent,
            isError: true,
          };
        }

        return {
          content: [{ type: "text", text: outputText }],
          details,
          structuredContent,
        };
      } finally {
        clearUpdateTimer();
      }
    },
  };
}
