'use client';

import { ChevronDown } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { cn } from '@/lib/utils';

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <section
      className={cn(
        'rounded-xl border border-hairline bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.04)]',
        className,
      )}
    >
      {children}
    </section>
  );
}

/**
 * A card whose body folds away behind its title. The action slot stays reachable while folded —
 * "Poll now" is exactly what you want on a panel you are not looking at.
 *
 * The body is unmounted rather than hidden, because a Recharts `ResponsiveContainer` measured
 * inside a `display:none` parent comes back 0 wide and stays that way.
 */
export function CollapsibleCard({
  title,
  subtitle,
  action,
  className,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const bodyId = useId();

  return (
    <Card className={className}>
      <header
        className={cn(
          'flex flex-wrap items-start justify-between gap-3 px-4 py-3',
          open && 'border-b border-hairline',
        )}
      >
        <div className="min-w-0">
          <h2 className="text-sm font-semibold tracking-tight text-ink">
            <button
              type="button"
              aria-expanded={open}
              aria-controls={bodyId}
              onClick={() => setOpen((wasOpen) => !wasOpen)}
              className="-m-1 flex items-center gap-2 rounded-md p-1 text-left transition-colors hover:bg-ink/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-series-1"
            >
              <ChevronDown
                aria-hidden
                className={cn(
                  'size-4 shrink-0 text-ink-muted transition-transform',
                  !open && '-rotate-90',
                )}
              />
              {title}
            </button>
          </h2>
          {subtitle ? <p className="mt-0.5 pl-6 text-xs text-ink-muted">{subtitle}</p> : null}
        </div>
        {action}
      </header>
      <div id={bodyId}>{open ? children : null}</div>
    </Card>
  );
}

export function CardBody({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('p-4', className)}>{children}</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-8 text-center text-sm text-ink-muted">{children}</p>;
}
