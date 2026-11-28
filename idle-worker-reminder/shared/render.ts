/** Payload of an "idle-worker-reminder" timeline row (matches the server append and the client zod schema). */
export interface ReminderData {
  text: string;
  at: string;
}

/**
 * The text to show for a timeline row, or null when there is nothing to show.
 * The host passes `{ agentId, item: { type, kind, version, data }, theme, ... }`, so the payload is `item.data`;
 * a row with a missing or malformed payload must render nothing instead of crashing the screen.
 */
export function reminderBody(props: { item?: { data?: Partial<ReminderData> | null } | null }): string | null {
  const text = props?.item?.data?.text;
  return typeof text === "string" && text.length > 0 ? text : null;
}
