import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OUTPUT_FILE_MODE = 0o600;

function createOutputFilePath(prefix: string, extension: string): string {
  return join(tmpdir(), `${prefix}-${randomBytes(8).toString("hex")}${extension}`);
}

export async function writeOutputFile(prefix: string, extension: string, data: string | Uint8Array): Promise<string> {
  const filePath = createOutputFilePath(prefix, extension);
  await writeFile(filePath, data, { mode: OUTPUT_FILE_MODE, flag: "wx" });
  return filePath;
}

export type OutputFileResult = { kind: "saved"; path: string } | { kind: "failed"; error: string };

export interface OutputFileStream {
  readonly result: OutputFileResult;
  write(data: string | Uint8Array): void;
  close(): Promise<OutputFileResult>;
}

/** Stream tool output to a secure temp file (`0o600`, `wx`), swallowing fatal stream crashes into `result`. */
export function createOutputFileStream(prefix: string, extension: string): OutputFileStream {
  const filePath = createOutputFilePath(prefix, extension);
  const stream: WriteStream = createWriteStream(filePath, { mode: OUTPUT_FILE_MODE, flags: "wx" });
  let result: OutputFileResult = { kind: "saved", path: filePath };
  let opened = false;
  let removed: Promise<void> | undefined;

  stream.once("open", () => {
    opened = true;
  });
  stream.on("error", (cause) => {
    if (result.kind === "saved") {
      result = { kind: "failed", error: cause.message };
    }
    if (opened) {
      removed ??= rm(filePath, { force: true }).catch(() => {});
    }
  });

  const closed = new Promise<void>((resolve) => stream.once("close", resolve));
  return {
    get result() {
      return result;
    },
    write(data) {
      if (result.kind === "saved" && stream.writable) {
        stream.write(data);
      }
    },
    async close() {
      if (!stream.destroyed) {
        stream.end();
      }
      await closed;
      await removed;
      return result;
    },
  };
}
