export type AlertKind = 'ssl' | 'container' | 'traffic' | 'system' | 'failover';
export type AlertSeverity = 'critical' | 'warning' | 'info';

export interface AlertInput {
  kind: AlertKind;
  /** Human-readable identity of the thing being watched, e.g. `api.example.com:443`. */
  targetKey: string;
  severity: Exclude<AlertSeverity, 'info'>;
  title: string;
  message: string;
  /** Stable id of the *condition*. Two raises with the same fingerprint are the same incident. */
  fingerprint: string;
  /** Sub-state of the condition. A change re-notifies immediately. */
  state?: string;
}

export interface Notification {
  severity: AlertSeverity;
  title: string;
  message: string;
  targetKey: string;
  kind: AlertKind;
  at: Date;
  /**
   * The stored alert this announces. Absent for recovery notices and the test message, which
   * have nothing left to act on — a channel that can offer buttons offers them only when set.
   */
  alertId?: number;
  /** A container that has disappeared, which can be forgotten instead of only muted. */
  forgettable?: boolean;
  /** A failover alert's own button: switch the record to DR, or point it back. */
  failover?: 'switch' | 'failBack';
  /** The thread an earlier notice for this incident opened. Only the Discord bot keeps one. */
  threadId?: string;
}

/** What a channel hands back about a delivery, for the next notice of the same incident. */
export interface Delivery {
  threadId?: string;
}

export interface Notifier {
  readonly name: string;
  send(notification: Notification): Promise<Delivery | void>;
  deleteThread?(threadId: string): Promise<void>;
}

export const SEVERITY_STYLE: Record<
  AlertSeverity,
  { emoji: string; hex: string; decimal: number; label: string }
> = {
  critical: { emoji: '🔴', hex: '#d92d20', decimal: 0xd92d20, label: 'CRITICAL' },
  warning: { emoji: '🟠', hex: '#f79009', decimal: 0xf79009, label: 'WARNING' },
  info: { emoji: '🟢', hex: '#12b76a', decimal: 0x12b76a, label: 'RESOLVED' },
};
