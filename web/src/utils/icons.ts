import { escHtml } from "../utils.js";

/**
 * Unified 20×20 1.5px-stroke technical SVG icon registry (Master Design System §5).
 * Replaces Unicode / emoji glyphs across all primary views and chrome.
 */
export const ICONS = {
  // Primary Navigation Icons (MASTER.md §5)
  studio:
    '<circle cx="10" cy="5" r="2"/><circle cx="5" cy="14.5" r="2"/><circle cx="15" cy="14.5" r="2"/><path d="M8.9 6.7L6.1 12.8M11.1 6.7l2.8 6.1M7 14.5h6"/>',
  feed: '<path d="M4 5.5h12M4 10h9M4 14.5h11"/>',
  usage: '<path d="M3.5 16.5h13"/><path d="M6 16.5V11M10 16.5V6.5M14 16.5V9"/>',
  team: '<circle cx="8" cy="7" r="2.5"/><path d="M3.5 16c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4"/><circle cx="14.2" cy="8" r="2"/><path d="M13.5 12.4c1.8.3 3 1.6 3 3.6"/>',
  board:
    '<rect x="3" y="3.5" width="14" height="13" rx="2"/><path d="M7.6 3.5v13M12.4 3.5v13M7.6 9.5h4.8"/>',
  mockups:
    '<rect x="3" y="3.5" width="14" height="13" rx="2"/><path d="M8.5 3.5v13M3 7.5h5.5"/>',
  doctor:
    '<path d="M10 3.2l5.5 2.2v4.4c0 3.6-2.3 6.2-5.5 7-3.2-.8-5.5-3.4-5.5-7V5.4L10 3.2z"/><path d="M6.8 10h1.6l1.1-2.1 1.4 4.2 1-2.1h1.5"/>',
  more:
    '<circle cx="4.5" cy="10" r="1.25" fill="currentColor"/><circle cx="10" cy="10" r="1.25" fill="currentColor"/><circle cx="15.5" cy="10" r="1.25" fill="currentColor"/>',

  // Theme & Shell Controls
  sun: '<circle cx="10" cy="10" r="3.2"/><path d="M10 3v1.8M10 15.2V17M3 10h1.8M15.2 10H17M5.1 5.1l1.3 1.3M13.6 13.6l1.3 1.3M14.9 5.1l-1.3 1.3M6.4 13.6l-1.3 1.3"/>',
  moon: '<path d="M15.8 11.7A6.2 6.2 0 0 1 8.3 4.2a6.2 6.2 0 1 0 7.5 7.5Z"/>',
  feedback:
    '<path d="M3.5 4.5h13a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1H7.8l-3.8 2.8V14H3.5a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1Z"/><path d="M6.5 8.2h7M6.5 11h4.5"/>',
  lock: '<rect x="4.5" y="9" width="11" height="7.5" rx="1.8"/><path d="M7 9V6.8a3 3 0 0 1 6 0V9"/>',

  // Coaching, Status & Actions
  help: '<circle cx="10" cy="10" r="7"/><path d="M7.9 7.8a2.2 2.2 0 0 1 4.2.9c0 1.4-2.1 1.7-2.1 3"/><path d="M10 14.3h.01"/>',
  info: '<circle cx="10" cy="10" r="7"/><path d="M10 9v4.5M10 6.3h.01"/>',
  copy: '<rect x="7" y="7" width="9" height="9.5" rx="1.5"/><path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v6.5A1.5 1.5 0 0 0 5 13h2"/>',
  check: '<path d="M4.5 10.4l3.5 3.5 7.5-7.8"/>',
  search: '<circle cx="8.8" cy="8.8" r="5"/><path d="M12.6 12.6l3.9 3.9"/>',
  refresh:
    '<path d="M16 6.5A6.5 6.5 0 0 0 4.8 7.4M4 13.5a6.5 6.5 0 0 0 11.2-.9"/><path d="M16 3.5v3h-3M4 16.5v-3h3"/>',
  close: '<path d="M5 5l10 10M15 5L5 15"/>',
  chevron: '<path d="M5.5 7.5L10 12l4.5-4.5"/>',
  chevronUp: '<path d="M5.5 12.5L10 8l4.5 4.5"/>',
  chevronRight: '<path d="M7.5 5.5L12 10l-4.5 4.5"/>',
  filter: '<path d="M3.5 5h13l-5 5.8v4.4l-3 1.3v-5.7L3.5 5Z"/>',
  sliders:
    '<path d="M4 6h12M4 10h12M4 14h12"/><circle cx="7.5" cy="6" r="1.5" fill="currentColor"/><circle cx="12.5" cy="10" r="1.5" fill="currentColor"/><circle cx="8.5" cy="14" r="1.5" fill="currentColor"/>',
  external: '<path d="M11.5 3.5h5v5M16.5 3.5L9.5 10.5M14.5 11.5v4a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h4"/>',
  send: '<path d="M3.5 10l13-6-3.2 13-3-4.8L3.5 10Z"/><path d="M10.3 12.2L16.5 4"/>',
  expand: '<path d="M12 3.5h4.5V8M8 16.5H3.5V12M16.5 3.5L11.5 8.5M3.5 16.5l5-5"/>',
  collapse: '<path d="M16.5 7.5H12V3M3.5 12.5H8V17M12 7.5l4.5-4.5M8 12.5L3.5 17"/>',
  warning:
    '<path d="M10 3.2L17 15.8a1 1 0 0 1-.88 1.48H3.88A1 1 0 0 1 3 15.8L10 3.2Z"/><path d="M10 8v3.6M10 14.1h.01"/>',
  alert: '<circle cx="10" cy="10" r="7"/><path d="M10 6.5v4.3M10 13.5h.01"/>',
  eye: '<path d="M2.5 10s2.8-4.5 7.5-4.5 7.5 4.5 7.5 4.5-2.8 4.5-7.5 4.5S2.5 10 2.5 10Z"/><circle cx="10" cy="10" r="2.1"/>',
  eyeOff:
    '<path d="M3 3l14 14M8.5 5.7A8.2 8.2 0 0 1 17.5 10a10.4 10.4 0 0 1-2.5 2.9M5.2 6.9A10.7 10.7 0 0 0 2.5 10s2.8 4.5 7.5 4.5c1.3 0 2.4-.3 3.4-.8"/>',
  pin: '<path d="M7 3.5h6l-1 4.5 2.5 2.5v1.5H10.7v4.5l-.7 1-.7-1V12H5.5v-1.5L8 8 7 3.5Z"/>',
} as const;

export type IconName = keyof typeof ICONS;

export interface RenderIconOptions {
  size?: number;
  className?: string;
  title?: string;
}

export function renderIcon(name: IconName, opts: RenderIconOptions = {}): string {
  const size = opts.size ?? 16;
  const cls = opts.className ? ` class="${escHtml(opts.className)}"` : "";
  const a11y = opts.title
    ? ` role="img" aria-label="${escHtml(opts.title)}"`
    : ' aria-hidden="true"';
  const titleEl = opts.title ? `<title>${escHtml(opts.title)}</title>` : "";
  const body = ICONS[name] ?? "";
  return `<svg${cls} viewBox="0 0 20 20" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"${a11y}>${titleEl}${body}</svg>`;
}

/**
 * Precision Obsidian geometric brand emblem (20×20).
 * Uses Signal Emerald accent node via `.node-accent` without gradients.
 */
export function renderBrandGlyph(size = 18): string {
  return `<svg viewBox="0 0 20 20" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="5.2" r="2.2" class="node-accent" stroke="none"/><circle cx="10" cy="5.2" r="2.2"/><circle cx="5.2" cy="14.5" r="2"/><circle cx="14.8" cy="14.5" r="2"/><path d="M8.8 7.1L6.2 12.6M11.2 7.1l2.6 5.5M7.2 14.5h5.6"/></svg>`;
}
