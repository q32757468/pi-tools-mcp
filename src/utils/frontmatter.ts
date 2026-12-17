import { parse } from "yaml";

export interface ParsedFrontmatter<T extends Record<string, unknown>> {
  frontmatter: T;
  body: string;
}

function stripBom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function extractFrontmatter(content: string): { yamlString: string | null; body: string } {
  const normalized = normalizeNewlines(stripBom(content));

  const openMatch = /^---[ \t]*\n/.exec(normalized);
  if (!openMatch) {
    return { yamlString: null, body: normalized };
  }

  const yamlStart = openMatch[0].length;
  const searchStart = yamlStart - 1;
  const closeMatch = /\n---[ \t]*(?:\n|$)/.exec(normalized.slice(searchStart));
  if (!closeMatch) {
    return { yamlString: null, body: normalized };
  }

  const closeIndex = searchStart + closeMatch.index;
  const yamlString = yamlStart <= closeIndex ? normalized.slice(yamlStart, closeIndex) : "";
  const body = normalized.slice(closeIndex + closeMatch[0].length).trim();

  return { yamlString, body };
}

/** Parse optional YAML frontmatter from a Markdown document, returning parsed metadata and trimmed body. */
export function parseFrontmatter<T extends Record<string, unknown> = Record<string, unknown>>(
  content: string,
): ParsedFrontmatter<T> {
  const { yamlString, body } = extractFrontmatter(content);
  if (yamlString === null) {
    return { frontmatter: {} as T, body };
  }
  const parsed = parse(yamlString);
  if (parsed === null || parsed === undefined) {
    return { frontmatter: {} as T, body };
  }
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Frontmatter must be a YAML mapping");
  }
  return { frontmatter: parsed as T, body };
}

/** Return the Markdown body with leading YAML frontmatter removed and trimmed. */
export function stripFrontmatter(content: string): string {
  return parseFrontmatter(content).body;
}
