import { constants } from "node:fs";
import { open as fsOpen, readFile as fsReadFile } from "node:fs/promises";
import { TextDecoder } from "node:util";
import { Type, type Static } from "typebox";
import type { ImageContent, ModelImageResizeLimits, TextContent, ToolDefinition } from "../types.js";
import { detectSupportedImageMimeTypeFromFile, processImage } from "../utils/image-process.js";
import { checkLocalFileAccess, findFile, readCandidates } from "../utils/path-utils.js";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead, type TruncationResult } from "../utils/truncate.js";
import { wrapToolDefinition } from "./tool-wrapper.js";

export const readSchema = Type.Object({
  path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
  offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
});

export type ReadToolInput = Static<typeof readSchema>;

const readOutputSchema = Type.Union([
  Type.String(),
  Type.Object({
    type: Type.Literal("image"),
    data: Type.String(),
    mimeType: Type.String(),
    note: Type.String(),
  }),
]);

export interface ReadToolDetails {
  truncation?: TruncationResult;
  imageUnsupportedByModel?: string;
}

export interface ReadOperations {
  readFile: (absolutePath: string) => Promise<Buffer>;
  access: (absolutePath: string) => Promise<void>;
  detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
  createReadStream?: (absolutePath: string, options: { signal?: AbortSignal }) => AsyncIterable<Uint8Array>;
}

export interface ReadToolOptions {
  autoResizeImages?: boolean;
  resizeOptions?: ModelImageResizeLimits;
  operations?: ReadOperations;
}

export interface LocalReadOperationsOptions {
  /** @internal Test hook invoked right before opening a local file (simulates open-time abort races). */
  onBeforeOpen?: (filePath: string) => void;
  /** @internal Test hook invoked for each chunk read from a local file stream. */
  onStreamChunk?: (chunk: Uint8Array) => void;
}

async function* readLocalFileChunks(
  filePath: string,
  options?: LocalReadOperationsOptions,
): AsyncIterable<Uint8Array> {
  options?.onBeforeOpen?.(filePath);
  const handle = await fsOpen(filePath, "r");
  try {
    const stats = await handle.stat();
    const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined;
    const stream = handle.createReadStream({ end, autoClose: false });
    if (!options?.onStreamChunk) {
      yield* stream;
      return;
    }
    for await (const chunk of stream) {
      options.onStreamChunk(chunk);
      yield chunk;
    }
  } finally {
    await handle.close();
  }
}

export function createLocalReadOperations(options?: LocalReadOperationsOptions): ReadOperations {
  return {
    readFile: (p) => fsReadFile(p),
    createReadStream: (p) => readLocalFileChunks(p, options),
    access: (p) => checkLocalFileAccess(p, constants.R_OK),
    detectImageMimeType: detectSupportedImageMimeTypeFromFile,
  };
}

const defaultReadOperations: ReadOperations = createLocalReadOperations();

function isStreamableRange(offset?: number, limit?: number): boolean {
  return (
    (offset === undefined || Number.isInteger(offset)) &&
    (limit === undefined || (Number.isInteger(limit) && limit >= 0))
  );
}

function selectLinesFromBuffer(
  buffer: Buffer,
  startLine: number,
  limit?: number,
): { totalFileLines: number; truncation: TruncationResult; firstLineBytes: number } {
  const allLines = buffer.toString("utf-8").split("\n");
  const endLine = limit === undefined ? undefined : Math.min(startLine + limit, allLines.length);
  const truncation = truncateHead(allLines.slice(startLine, endLine).join("\n"));
  const firstLineBytes = truncation.firstLineExceedsLimit
    ? Buffer.byteLength(allLines[startLine] ?? "", "utf-8")
    : 0;
  return { totalFileLines: allLines.length, truncation, firstLineBytes };
}

async function selectLinesFromStream(
  chunks: AsyncIterable<Uint8Array>,
  startLine: number,
  limit?: number,
  signal?: AbortSignal,
): Promise<{ totalFileLines: number; truncation: TruncationResult; firstLineBytes: number }> {
  const endLine = limit === undefined ? Number.POSITIVE_INFINITY : startLine + limit;
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const storedLines: string[] = [];
  let storedBytes = 0;
  let storedPastCaps = false;
  let line = 0;
  let selectedLines = 0;
  let selectedBytes = 0;
  let firstLineBytes = 0;
  let lastLineEmpty = true;
  let pieces: string[] | undefined = [];
  let lineBytes = 0;
  let lineHasText = false;

  const appendToLine = (text: string, start: number, end: number) => {
    lineHasText = true;
    if (!pieces) return;
    const piece = text.slice(start, end);
    if (lineBytes <= DEFAULT_MAX_BYTES) {
      pieces.push(piece);
    }
    lineBytes += Buffer.byteLength(piece, "utf-8");
  };

  const finishLine = () => {
    if (pieces) {
      if (selectedLines === 0) {
        firstLineBytes = lineBytes;
      }
      if (storedLines.length > DEFAULT_MAX_LINES || storedBytes > DEFAULT_MAX_BYTES) {
        storedPastCaps = true;
      }
      const text = pieces.join("");
      storedBytes += Buffer.byteLength(text, "utf-8") + (storedLines.length > 0 ? 1 : 0);
      storedLines.push(text);
    }
    selectedLines++;
    lastLineEmpty = !lineHasText;
    pieces = storedPastCaps ? undefined : [];
    lineBytes = 0;
    lineHasText = false;
  };

  const processText = (text: string) => {
    let position = 0;
    let selectionStart = -1;
    while (true) {
      const selected = line >= startLine && line < endLine;
      if (selected && selectionStart === -1) {
        selectionStart = position;
      }
      const newline = text.indexOf("\n", position);
      const end = newline === -1 ? text.length : newline;
      if (selected && end > position) {
        appendToLine(text, position, end);
      }
      if (newline === -1) {
        break;
      }
      if (selected) {
        finishLine();
        if (line + 1 === endLine) {
          selectedBytes += Buffer.byteLength(text.slice(selectionStart, newline), "utf-8");
          selectionStart = -1;
        }
      }
      line++;
      position = newline + 1;
    }
    if (selectionStart !== -1) {
      selectedBytes += Buffer.byteLength(text.slice(selectionStart), "utf-8");
    }
  };

  for await (const chunk of chunks) {
    if (signal?.aborted) {
      throw new Error("Operation aborted");
    }
    processText(decoder.decode(chunk, { stream: true }));
  }
  processText(decoder.decode());

  if (line >= startLine && line < endLine) {
    finishLine();
  }

  const truncation: TruncationResult = {
    ...truncateHead(storedLines.join("\n")),
    totalLines: selectedBytes === 0 ? 0 : selectedLines - (lastLineEmpty ? 1 : 0),
    totalBytes: selectedBytes,
  };
  return { totalFileLines: line + 1, truncation, firstLineBytes };
}

function toReadStructuredContent(content: Array<TextContent | ImageContent>) {
  const text = content.find((b) => b.type === "text")?.text ?? "";
  const image = content.find((b): b is ImageContent => b.type === "image");
  return image ? { type: "image", data: image.data, mimeType: image.mimeType, note: text } : text;
}

export function createReadToolDefinition(
  cwd: string,
  options?: ReadToolOptions,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
  const autoResizeImages = options?.autoResizeImages ?? true;
  const fallbackResizeOptions = options?.resizeOptions;
  const ops = options?.operations ?? defaultReadOperations;

  return {
    name: "read",
    label: "read",
    description: `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
    promptSnippet: "Read file contents",
    promptGuidelines: ["Use read to examine files instead of cat or sed."],
    parameters: readSchema,
    outputSchema: readOutputSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Operation aborted"));
          return;
        }
        let aborted = false;
        const onAbort = () => {
          aborted = true;
          reject(new Error("Operation aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        (async () => {
          try {
            const lookup = await findFile(
              readCandidates(params.path, ctx?.cwd || cwd),
              (candidate) => ops.access(candidate),
              options?.operations ? "custom" : "local",
              signal,
            );
            if (aborted) return;
            if (lookup.kind === "failed") throw lookup.error;

            const absolutePath = lookup.candidate.absolutePath;
            const mimeType = ops.detectImageMimeType ? await ops.detectImageMimeType(absolutePath) : undefined;
            let content: Array<TextContent | ImageContent>;
            let details: ReadToolDetails | undefined;

            if (mimeType) {
              const buffer = await ops.readFile(absolutePath);
              const processed = await processImage(buffer, mimeType, {
                autoResizeImages,
                resizeOptions: ctx?.model?.inputLimits?.images?.resize ?? fallbackResizeOptions,
              });
              if (!processed.ok) {
                content = [{ type: "text", text: `Read image file [${mimeType}]\n${processed.message}` }];
              } else {
                let note = `Read image file [${processed.mimeType}]`;
                if (processed.hints.length > 0) {
                  note += `\n${processed.hints.join("\n")}`;
                }
                content = [
                  { type: "text", text: note },
                  { type: "image", data: processed.data, mimeType: processed.mimeType },
                ];
                if (ctx?.model && !ctx.model.input.includes("image")) {
                  details = { imageUnsupportedByModel: ctx.model.id };
                }
              }
            } else {
              const startLine = params.offset ? Math.max(0, params.offset - 1) : 0;
              const startLineDisplay = startLine + 1;
              const { totalFileLines, truncation, firstLineBytes } =
                ops.createReadStream && isStreamableRange(params.offset, params.limit)
                  ? await selectLinesFromStream(
                      ops.createReadStream(absolutePath, { signal }),
                      startLine,
                      params.limit,
                      signal,
                    )
                  : selectLinesFromBuffer(await ops.readFile(absolutePath), startLine, params.limit);

              if (aborted) return;
              if (startLine >= totalFileLines) {
                throw new Error(`Offset ${params.offset} is beyond end of file (${totalFileLines} lines total)`);
              }

              const userLimitedLines =
                params.limit === undefined ? undefined : Math.min(startLine + params.limit, totalFileLines) - startLine;

              let outputText: string;
              if (truncation.firstLineExceedsLimit) {
                outputText = `[Line ${startLineDisplay} is ${formatSize(firstLineBytes)}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${lookup.candidate.spelling} | head -c ${DEFAULT_MAX_BYTES}]`;
                details = { truncation };
              } else if (truncation.truncated) {
                const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
                const nextOffset = endLineDisplay + 1;
                outputText = truncation.content;
                if (truncation.truncatedBy === "lines") {
                  outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`;
                } else {
                  outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
                }
                details = { truncation };
              } else if (userLimitedLines !== undefined && startLine + userLimitedLines < totalFileLines) {
                const remaining = totalFileLines - (startLine + userLimitedLines);
                const nextOffset = startLine + userLimitedLines + 1;
                outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
              } else {
                outputText = truncation.content;
              }

              content = [{ type: "text", text: outputText }];
            }

            if (aborted) return;
            signal?.removeEventListener("abort", onAbort);
            resolve({ content, details });
          } catch (error) {
            signal?.removeEventListener("abort", onAbort);
            if (!aborted) reject(error);
          }
        })();
      }).then((result: any) => ({ ...result, structuredContent: toReadStructuredContent(result.content) }));
    },
  };
}

export function createReadTool(cwd: string, options?: ReadToolOptions) {
  return wrapToolDefinition(createReadToolDefinition(cwd, options));
}
