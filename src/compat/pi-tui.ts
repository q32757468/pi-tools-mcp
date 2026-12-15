/**
 * Lightweight no-op placeholders for `@earendil-works/pi-tui` / `@mariozechner/pi-tui`
 * so tool extensions that import TUI components for optional `renderCall`/`renderResult`
 * load cleanly in headless MCP mode without pulling in `pi-tui`.
 */

class NoOpComponent {
  constructor(..._args: unknown[]) {}
  render(): string[] {
    return [];
  }
  invalidate(): void {}
  dispose(): void {}
}

export class Text extends NoOpComponent {}
export class Box extends NoOpComponent {}
export class Container extends NoOpComponent {}
export class Spacer extends NoOpComponent {}
export class Markdown extends NoOpComponent {}
export class TruncatedText extends NoOpComponent {}
export class Input extends NoOpComponent {}
export class SelectList extends NoOpComponent {}
export class Editor extends NoOpComponent {}

export function getCapabilities() {
  return { images: false, hyperlinks: false, trueColor: false };
}
export function setImageTranscoder() {}
export function getImageDimensions() {
  return undefined;
}
export function hyperlink(text: string) {
  return text;
}
export function imageFallback(mimeType: string) {
  return `[image:${mimeType}]`;
}
export function truncateToWidth(text: string) {
  return text;
}
export function visibleWidth(text: string) {
  return text.length;
}
export function matchesKey() {
  return false;
}

export const Key = new Proxy(
  {},
  {
    get(_target, prop) {
      return String(prop);
    },
  },
);
