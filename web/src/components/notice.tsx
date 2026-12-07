// A message that stays on the page with its recovery action (DESIGN.md: persistent failures are inline, never only a toast).
// The tone is never carried by colour alone: an icon and a heading say it too.
import type { ReactNode } from 'react';
import { AlertIcon } from './icons.tsx';

export function Notice({ title, children, actions, tone = 'danger' }: { title: string; children?: ReactNode; actions?: ReactNode; tone?: 'danger' | 'warning' }) {
  const color = tone === 'danger' ? 'text-danger' : 'text-warning';
  return (
    <div role="alert" className="rounded-xl border border-control-border bg-surface p-4">
      <p className={`flex items-center gap-2 text-base font-semibold ${color}`}>
        <AlertIcon />
        <span>{title}</span>
      </p>
      {children === undefined ? null : <div className="mt-2 text-base text-text">{children}</div>}
      {actions === undefined ? null : <div className="mt-3 flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}
