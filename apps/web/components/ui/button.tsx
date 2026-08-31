'use client';

import { cva, type VariantProps } from 'class-variance-authority';
import type { ButtonHTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

const button = cva(
  'inline-flex items-center justify-center gap-1.5 rounded-md text-xs font-medium ' +
    'transition-colors disabled:cursor-not-allowed disabled:opacity-50 ' +
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-series-1',
  {
    variants: {
      variant: {
        outline: 'border border-hairline bg-transparent text-ink-2 hover:bg-ink/5 hover:text-ink',
        ghost: 'text-ink-muted hover:bg-ink/5 hover:text-ink',
        solid: 'bg-ink text-plane hover:opacity-90',
      },
      size: { sm: 'h-7 px-2.5', md: 'h-8 px-3' },
      active: { true: 'border-series-1 text-series-1', false: '' },
    },
    defaultVariants: { variant: 'outline', size: 'sm', active: false },
  },
);

export function Button({
  className,
  variant,
  size,
  active,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof button>) {
  return (
    <button type="button" className={cn(button({ variant, size, active }), className)} {...props} />
  );
}
