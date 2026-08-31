import { cva, type VariantProps } from 'class-variance-authority';
import { AlertTriangle, CheckCircle2, CircleDashed, XCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

const badge = cva(
  'inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium whitespace-nowrap',
  {
    variants: {
      tone: {
        good: 'bg-good/12 text-good',
        warning: 'bg-warning/16 text-[color-mix(in_oklab,var(--warning),var(--ink)_35%)]',
        serious: 'bg-serious/16 text-[color-mix(in_oklab,var(--serious),var(--ink)_25%)]',
        critical: 'bg-critical/12 text-critical',
        neutral: 'bg-ink/6 text-ink-2',
      },
    },
    defaultVariants: { tone: 'neutral' },
  },
);

const ICONS = {
  good: CheckCircle2,
  warning: AlertTriangle,
  serious: AlertTriangle,
  critical: XCircle,
  neutral: CircleDashed,
} as const;

export type Tone = keyof typeof ICONS;

/**
 * A status is always an icon plus a word. Colour is the third channel, never the only one —
 * which is also what keeps the sub-3:1 status hues legible on the light surface.
 */
export function Badge({
  tone = 'neutral',
  icon = true,
  children,
  className,
}: VariantProps<typeof badge> & { icon?: boolean; children: ReactNode; className?: string }) {
  const Icon = ICONS[(tone ?? 'neutral') as Tone];
  return (
    <span className={cn(badge({ tone }), className)}>
      {icon ? <Icon aria-hidden className="size-3.5 shrink-0" /> : null}
      {children}
    </span>
  );
}
