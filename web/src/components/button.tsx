// Button looks from DESIGN.md: primary is accent fill with on-accent text, secondary is a surface with a control border. Both are
// at least 44 px high (the touch target), 8 px corners and a 14 or 16 px label, never all caps. The focus ring comes from the
// global :focus-visible rule. `buttonClass` styles links as buttons too.

const base =
  'inline-flex min-h-11 whitespace-nowrap items-center justify-center gap-2 rounded-lg px-4 text-base font-semibold transition-colors duration-150 motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60';

export const buttonClass = {
  primary: `${base} bg-accent text-on-accent hover:opacity-90`,
  secondary: `${base} border border-control-border bg-surface text-text hover:bg-surface-muted`,
  quiet: `${base} text-text-muted hover:bg-surface-muted hover:text-text`,
} as const;

export type ButtonKind = keyof typeof buttonClass;
