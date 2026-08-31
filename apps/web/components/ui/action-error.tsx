import { CircleAlert } from 'lucide-react';

/**
 * Inline failure notice for the dashboard's action buttons.
 *
 * Without it a 502 from the API proxy leaves the spinner stopping, the button re-enabling, and
 * nothing else happening — indistinguishable from success.
 */
export function ActionError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <span className="inline-flex items-center gap-1 text-xs text-critical" role="status">
      <CircleAlert aria-hidden className="size-3.5 shrink-0" />
      {message}
    </span>
  );
}

export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
