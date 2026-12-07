// The Appearance panel's values as the readers apply them (DES-0002, Behaviour 6; DESIGN.md, Reading themes and Typography).
// Pure helpers: the page colours of each reading theme, what "Follow app" resolves to, the reading column of each page width,
// the font stacks, and the frame's appearance message. Shared by the TXT reader (app document) and the EPUB frame.
import {
  FONT_SIZE_RANGE,
  LINE_HEIGHT_RANGE,
  type FrameAppearance,
  type FrameColours,
  type ReaderPreferences,
} from '../../lib/contracts.ts';

/** DESIGN.md, Reading themes: canvas, text and link colours. */
export const READING_THEMES: Record<'light' | 'sepia' | 'dark', FrameColours> = {
  light: { canvas: '#ffffff', text: '#1d2922', link: '#166534' },
  sepia: { canvas: '#f4ecd8', text: '#403526', link: '#71501a' },
  dark: { canvas: '#111814', text: '#edf4ee', link: '#86efac' },
};

/** The reading theme a preference shows: "Follow app" is the shell's own light or dark. */
export function resolvedTheme(theme: ReaderPreferences['theme'], appIsDark: boolean): keyof typeof READING_THEMES {
  if (theme === 'follow') return appIsDark ? 'dark' : 'light';
  return theme;
}

/** The reading column of each page width, in characters (DESIGN.md: 65ch is the comfortable default). */
export const PAGE_WIDTH_CHARS: Record<ReaderPreferences['page_width'], number> = { narrow: 50, comfortable: 65, wide: 85 };

/** Platform stacks only, nothing downloaded (DESIGN.md, Typography); "Original" keeps the publication's or the reader's own. */
export const FONT_STACKS = {
  serif: "Georgia, 'Noto Serif', 'Times New Roman', 'Noto Naskh Arabic', 'Traditional Arabic', serif",
  sans: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Noto Sans', 'Noto Naskh Arabic', sans-serif",
} as const;

/** The steps the panel's controls move by. */
export const FONT_SIZE_STEP = 1;
export const LINE_HEIGHT_STEP = 0.05;

/** A line spacing rounded to the panel's step, within its range (a range input reports floating-point sums). */
export function roundLineHeight(value: number): number {
  const stepped = Math.round(value / LINE_HEIGHT_STEP) * LINE_HEIGHT_STEP;
  return Math.min(LINE_HEIGHT_RANGE.max, Math.max(LINE_HEIGHT_RANGE.min, Math.round(stepped * 100) / 100));
}

export function clampFontSize(value: number): number {
  return Math.min(FONT_SIZE_RANGE.max, Math.max(FONT_SIZE_RANGE.min, Math.round(value)));
}

/** The appearance message for the frame: the preferences, with the theme resolved to colours. */
export function frameAppearance(preferences: ReaderPreferences, appIsDark: boolean): FrameAppearance {
  return {
    font_size: preferences.font_size,
    font_family: preferences.font_family,
    line_height: preferences.line_height,
    page_width: preferences.page_width,
    colours: READING_THEMES[resolvedTheme(preferences.theme, appIsDark)],
  };
}

/** Whether the shell shows dark: `data-app-theme` on the root wins, otherwise the system setting (tokens.css). */
export function appIsDark(root: { getAttribute(name: string): string | null }, systemDark: boolean): boolean {
  const set = root.getAttribute('data-app-theme');
  if (set === 'dark') return true;
  if (set === 'light') return false;
  return systemDark;
}

/**
 * The TXT reader's text column for an appearance (the app document's own CSS): size, spacing, font and column width. "Original"
 * is the platform serif, the reading default (DESIGN.md, Typography): a text file has no font of its own.
 */
export function txtAppearanceStyle(appearance: FrameAppearance): { fontSize: string; lineHeight: string; fontFamily: string; maxWidth: string } {
  return {
    fontSize: `${appearance.font_size}px`,
    lineHeight: String(appearance.line_height),
    fontFamily: appearance.font_family === 'sans' ? FONT_STACKS.sans : FONT_STACKS.serif,
    maxWidth: `${PAGE_WIDTH_CHARS[appearance.page_width]}ch`,
  };
}
