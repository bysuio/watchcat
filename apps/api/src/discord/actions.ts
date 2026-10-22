/**
 * What a button on an alert asks for, and how that request travels in its `custom_id`.
 *
 * The id is the whole message: Discord hands it back verbatim when the button is pressed, and
 * watchcat keeps no record of which messages it sent. So it carries the alert id and nothing
 * the press could not re-check — whether the alert is still open, and what it is about, are
 * read from the database at press time, not trusted from the button.
 */
export type AlertAction =
  | { kind: 'mute'; alertId: number; minutes: number }
  | { kind: 'forget' | 'switch' | 'failBack'; alertId: number };

/** The mute buttons offered on every alert, as minutes. A week stays in the dashboard. */
export const MUTE_CHOICES = [
  { minutes: 60, label: 'Mute 1h' },
  { minutes: 8 * 60, label: 'Mute 8h' },
  { minutes: 24 * 60, label: 'Mute 24h' },
] as const;

export function encodeAction(action: AlertAction): string {
  return action.kind === 'mute'
    ? `mute:${action.alertId}:${action.minutes}`
    : `${action.kind}:${action.alertId}`;
}

/** Null for anything watchcat did not write — an old message, or a button from another bot. */
export function decodeAction(customId: string): AlertAction | null {
  const mute = /^mute:(\d+):(\d+)$/.exec(customId);
  if (mute) return { kind: 'mute', alertId: Number(mute[1]), minutes: Number(mute[2]) };
  const other = /^(forget|switch|failBack):(\d+)$/.exec(customId);
  if (other) {
    return { kind: other[1] as 'forget' | 'switch' | 'failBack', alertId: Number(other[2]) };
  }
  return null;
}
