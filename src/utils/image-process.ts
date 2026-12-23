import { open } from "node:fs/promises";
import type { ModelImageResizeLimits } from "../types.js";
import { formatSize } from "./truncate.js";

export interface ProcessedImageSuccess {
  ok: true;
  data: string;
  mimeType: string;
  hints: string[];
}

export interface ResizedImage {
  data: string;
  mimeType: string;
  width: number;
  height: number;
}

interface InternalProcessedImageSuccess extends ProcessedImageSuccess {
  width?: number;
  height?: number;
}

type InternalProcessedImageResult = InternalProcessedImageSuccess | ProcessedImageError;

export interface ProcessedImageError {
  ok: false;
  message: string;
}

export type ProcessedImageResult = ProcessedImageSuccess | ProcessedImageError;

const DEFAULT_RESIZE_OPTIONS: Required<ModelImageResizeLimits> = {
  maxWidth: 2000,
  maxHeight: 2000,
  maxBytes: Math.floor(4.5 * 1024 * 1024),
  jpegQuality: 80,
};

type PhotonModule = typeof import("@silvia-odwyer/photon-node");

let photonPromise: Promise<PhotonModule | null> | undefined;

async function loadPhoton(): Promise<PhotonModule | null> {
  photonPromise ??= import("@silvia-odwyer/photon-node").catch(() => null);
  return photonPromise;
}

/** Detect supported raster image MIME type from a header byte slice. */
export function detectSupportedImageMimeType(buf: Uint8Array): string | undefined {
  const bytesRead = buf.byteLength;
  if (bytesRead < 2) {
    return undefined;
  }

  // JPEG: FF D8 FF
  if (bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytesRead >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  // GIF: GIF87a / GIF89a
  if (bytesRead >= 6) {
    const head6 = Buffer.from(buf.subarray(0, 6)).toString("ascii");
    if (head6 === "GIF87a" || head6 === "GIF89a") {
      return "image/gif";
    }
  }
  // WebP: RIFF....WEBP
  if (
    bytesRead >= 12 &&
    Buffer.from(buf.subarray(0, 4)).toString("ascii") === "RIFF" &&
    Buffer.from(buf.subarray(8, 12)).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return "image/bmp";
  }

  return undefined;
}

/** Detect supported raster image MIME type by reading file header magic bytes. */
export async function detectSupportedImageMimeTypeFromFile(filePath: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(filePath, "r");
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    return detectSupportedImageMimeType(buf.subarray(0, bytesRead));
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function normalizeInlineMimeType(mimeType: string): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  if (typeof mimeType !== "string") return null;
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (base) {
    case "image/png":
      return "image/png";
    case "image/jpeg":
    case "image/jpg":
      return "image/jpeg";
    case "image/gif":
      return "image/gif";
    case "image/webp":
      return "image/webp";
    default:
      return null;
  }
}

function readOrientationFromTiff(bytes: Uint8Array, tiffStart: number): number {
  if (tiffStart + 8 > bytes.length) return 1;
  const byteOrder = (bytes[tiffStart] << 8) | bytes[tiffStart + 1];
  if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) return 1;
  const le = byteOrder === 0x4949;
  const read16 = (pos: number) => (le ? bytes[pos] | (bytes[pos + 1] << 8) : (bytes[pos] << 8) | bytes[pos + 1]);
  const read32 = (pos: number) =>
    le
      ? bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24)
      : ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;

  const ifdStart = tiffStart + read32(tiffStart + 4);
  if (ifdStart + 2 > bytes.length) return 1;
  const entryCount = read16(ifdStart);
  for (let i = 0; i < entryCount; i++) {
    const entryPos = ifdStart + 2 + i * 12;
    if (entryPos + 12 > bytes.length) return 1;
    if (read16(entryPos) === 0x0112) {
      const value = read16(entryPos + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function readJpegExifOrientation(bytes: Uint8Array): number {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  let offset = 2;
  while (offset < bytes.length - 1) {
    if (bytes[offset] !== 0xff) return 1;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset++;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return 1;
    if (offset + 4 > bytes.length) return 1;
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (marker === 0xe1 && offset + 10 <= bytes.length) {
      const segStart = offset + 4;
      if (
        bytes[segStart] === 0x45 &&
        bytes[segStart + 1] === 0x78 &&
        bytes[segStart + 2] === 0x69 &&
        bytes[segStart + 3] === 0x66 &&
        bytes[segStart + 4] === 0x00 &&
        bytes[segStart + 5] === 0x00
      ) {
        return readOrientationFromTiff(bytes, segStart + 6);
      }
    }
    offset += 2 + length;
  }
  return 1;
}

function applyExifOrientation(
  photon: PhotonModule,
  image: InstanceType<PhotonModule["PhotonImage"]>,
  bytes: Uint8Array,
): InstanceType<PhotonModule["PhotonImage"]> {
  const orientation = readJpegExifOrientation(bytes);
  switch (orientation) {
    case 2:
      photon.fliph(image);
      return image;
    case 3:
      return photon.rotate(image, 180);
    case 4:
      photon.flipv(image);
      return image;
    case 5: {
      const rotated = photon.rotate(image, 90);
      try {
        photon.fliph(rotated);
        return rotated;
      } catch (err) {
        rotated.free();
        throw err;
      }
    }
    case 6:
      return photon.rotate(image, 90);
    case 7: {
      const rotated = photon.rotate(image, 270);
      try {
        photon.fliph(rotated);
        return rotated;
      } catch (err) {
        rotated.free();
        throw err;
      }
    }
    case 8:
      return photon.rotate(image, 270);
    default:
      return image;
  }
}

function encodeCandidate(bytes: Uint8Array, mimeType: string): { data: string; encodedSize: number; mimeType: string } {
  const data = Buffer.from(bytes).toString("base64");
  return {
    data,
    encodedSize: Buffer.byteLength(data, "utf-8"),
    mimeType,
  };
}

/**
 * Normalize non-inline image formats (e.g. BMP -> PNG) and optionally resize images
 * to fit within configured dimension and base64 byte limits.
 */
export async function processImage(
  inputBytes: Buffer | Uint8Array,
  mimeType: string,
  options?: {
    autoResizeImages?: boolean;
    resizeOptions?: ModelImageResizeLimits;
  },
): Promise<ProcessedImageResult> {
  const result = await processImageInternal(inputBytes, mimeType, options);
  if (!result.ok) {
    return result;
  }
  return {
    ok: true,
    data: result.data,
    mimeType: result.mimeType,
    hints: result.hints,
  };
}

/**
 * Resize and orient an image to fit within dimension and base64 byte limits,
 * returning base64 data, MIME type, and final pixel dimensions (or `undefined` on failure).
 */
export async function resizeImage(
  inputBytes: Uint8Array | Buffer,
  mimeType: string,
  options?: ModelImageResizeLimits,
): Promise<ResizedImage | undefined> {
  const result = await processImageInternal(inputBytes, mimeType, {
    autoResizeImages: true,
    resizeOptions: options,
    requireDimensions: true,
  });
  if (!result.ok || result.width === undefined || result.height === undefined) {
    return undefined;
  }
  return {
    data: result.data,
    mimeType: result.mimeType,
    width: result.width,
    height: result.height,
  };
}

async function processImageInternal(
  inputBytes: Buffer | Uint8Array,
  mimeType: string,
  options?: {
    autoResizeImages?: boolean;
    resizeOptions?: ModelImageResizeLimits;
    requireDimensions?: boolean;
  },
): Promise<InternalProcessedImageResult> {
  const autoResizeImages = options?.autoResizeImages ?? true;
  const opts: Required<ModelImageResizeLimits> = {
    maxWidth: options?.resizeOptions?.maxWidth ?? DEFAULT_RESIZE_OPTIONS.maxWidth,
    maxHeight: options?.resizeOptions?.maxHeight ?? DEFAULT_RESIZE_OPTIONS.maxHeight,
    maxBytes: options?.resizeOptions?.maxBytes ?? DEFAULT_RESIZE_OPTIONS.maxBytes,
    jpegQuality: options?.resizeOptions?.jpegQuality ?? DEFAULT_RESIZE_OPTIONS.jpegQuality,
  };

  if (opts.maxWidth <= 0 || opts.maxHeight <= 0 || opts.maxBytes <= 0) {
    return {
      ok: false,
      message: "[Image omitted: invalid resize limits.]",
    };
  }

  if (typeof mimeType !== "string") {
    return {
      ok: false,
      message: "[Image omitted: invalid image MIME type.]",
    };
  }

  let workingBytes = new Uint8Array(inputBytes);
  let normalizedMime = normalizeInlineMimeType(mimeType);
  let convertedFrom: string | undefined;
  const photon = await loadPhoton();

  if (!normalizedMime) {
    if (!photon) {
      return {
        ok: false,
        message: "[Image omitted: could not be converted to a supported inline image format.]",
      };
    }
    try {
      const raw = photon.PhotonImage.new_from_byteslice(workingBytes);
      let oriented: InstanceType<PhotonModule["PhotonImage"]>;
      try {
        oriented = applyExifOrientation(photon, raw, workingBytes);
      } catch (err) {
        raw.free();
        throw err;
      }
      if (oriented !== raw) raw.free();
      try {
        workingBytes = new Uint8Array(oriented.get_bytes());
        convertedFrom = mimeType;
        normalizedMime = "image/png";
      } finally {
        oriented.free();
      }
    } catch {
      return {
        ok: false,
        message: "[Image omitted: could not be converted to a supported inline image format.]",
      };
    }
  }

  const hints: string[] = [];
  if (convertedFrom) {
    hints.push(`[Image converted from ${convertedFrom} to ${normalizedMime}.]`);
  }

  const base64Size = Math.ceil(workingBytes.byteLength / 3) * 4;
  if (!autoResizeImages || !photon) {
    if (!options?.requireDimensions && (!autoResizeImages || base64Size < opts.maxBytes)) {
      return {
        ok: true,
        data: Buffer.from(workingBytes).toString("base64"),
        mimeType: normalizedMime,
        hints,
      };
    }
    return {
      ok: false,
      message: options?.requireDimensions
        ? "[Image omitted: image resizer is unavailable.]"
        : `[Image omitted: size (${formatSize(base64Size)}) exceeds limit (${formatSize(opts.maxBytes)}) and image resizer is unavailable.]`,
    };
  }

  let image: InstanceType<PhotonModule["PhotonImage"]> | undefined;
  try {
    const raw = photon.PhotonImage.new_from_byteslice(workingBytes);
    try {
      image = applyExifOrientation(photon, raw, workingBytes);
    } catch (err) {
      raw.free();
      throw err;
    }
    if (image !== raw) raw.free();

    const originalWidth = image.get_width();
    const originalHeight = image.get_height();
    const orientationNormalized = image !== raw || readJpegExifOrientation(workingBytes) !== 1;

    if (!orientationNormalized && originalWidth <= opts.maxWidth && originalHeight <= opts.maxHeight && base64Size < opts.maxBytes) {
      return {
        ok: true,
        data: Buffer.from(workingBytes).toString("base64"),
        mimeType: normalizedMime,
        hints,
        width: originalWidth,
        height: originalHeight,
      };
    }

    const pickSmallestAtDimensions = (targetWidth: number, targetHeight: number) => {
      const resized =
        targetWidth === originalWidth && targetHeight === originalHeight
          ? image!
          : photon.resize(image!, targetWidth, targetHeight, photon.SamplingFilter.Lanczos3);
      try {
        const pngCandidate = encodeCandidate(resized.get_bytes(), "image/png");
        const jpegCandidate = encodeCandidate(resized.get_bytes_jpeg(opts.jpegQuality), "image/jpeg");
        let best = pngCandidate.encodedSize <= jpegCandidate.encodedSize ? pngCandidate : jpegCandidate;

        if (best.encodedSize >= opts.maxBytes) {
          for (const q of [Math.min(opts.jpegQuality - 15, 65), 45, 30]) {
            if (q <= 0) continue;
            const candidate = encodeCandidate(resized.get_bytes_jpeg(q), "image/jpeg");
            if (candidate.encodedSize < best.encodedSize) {
              best = candidate;
            }
            if (best.encodedSize < opts.maxBytes) {
              break;
            }
          }
        }
        return { ...best, width: resized.get_width(), height: resized.get_height() };
      } finally {
        if (resized !== image) {
          resized.free();
        }
      }
    };

    let scale = Math.min(1, opts.maxWidth / Math.max(1, originalWidth), opts.maxHeight / Math.max(1, originalHeight));
    let chosen: { data: string; encodedSize: number; mimeType: string; width: number; height: number } | undefined;

    for (let attempt = 0; attempt < 6; attempt++) {
      const targetWidth = Math.max(1, Math.round(originalWidth * scale));
      const targetHeight = Math.max(1, Math.round(originalHeight * scale));
      const candidate = pickSmallestAtDimensions(targetWidth, targetHeight);
      chosen = candidate;
      if (candidate.encodedSize < opts.maxBytes || (candidate.width === 1 && candidate.height === 1)) {
        break;
      }
      scale *= 0.7;
    }

    if (!chosen || chosen.encodedSize >= opts.maxBytes) {
      return {
        ok: false,
        message: "[Image omitted: could not be resized below the inline image size limit.]",
      };
    }

    if (chosen.width !== originalWidth || chosen.height !== originalHeight) {
      const ratio = originalWidth / chosen.width;
      hints.push(
        `[Image: original ${originalWidth}x${originalHeight}, displayed at ${chosen.width}x${chosen.height}. Multiply coordinates by ${ratio.toFixed(2)} to map to original image.]`,
      );
    }

    return {
      ok: true,
      data: chosen.data,
      mimeType: chosen.mimeType,
      hints,
      width: chosen.width,
      height: chosen.height,
    };
  } catch {
    if (!options?.requireDimensions && base64Size < opts.maxBytes) {
      return {
        ok: true,
        data: Buffer.from(workingBytes).toString("base64"),
        mimeType: normalizedMime,
        hints,
      };
    }
    return {
      ok: false,
      message: "[Image omitted: failed to decode image.]",
    };
  } finally {
    image?.free();
  }
}
