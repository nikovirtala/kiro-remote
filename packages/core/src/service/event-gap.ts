/**
 * The one rule for a gap in a session's event numbers, shared by every reader that moves on with
 * a cursor: the session view's read ({@link readActivity}) and the events long poll
 * ({@link readEvents}).
 */

import type { EventItem } from "../repo/types.ts";

/**
 * How long a gap in the event numbers holds the cursor. `appendEvent` takes the next number on the
 * session's META and writes the event afterwards (with an S3 write in between for a large payload),
 * and two writers run at once (the bridge, and the API or the GitHub consumer), so event n+1 can be
 * stored before event n. An answer stops before a gap until the event after it is this old by its
 * `ts`: the missing one took its number earlier, so by then its writer has either written it or
 * died between the two writes (or its ttl has passed), and it will not come. 20 seconds is well
 * above a DynamoDB put and an S3 put with the SDK's retries, and short against the minute a card
 * may already lag behind on a long turn (design section 5.4).
 */
export const EVENT_GAP_WAIT_MS = 20_000;

/**
 * The events that can be given now: those before the first gap whose later event is younger than
 * {@link EVENT_GAP_WAIT_MS}. `expected` is the seq that must come first, or null when a gap before
 * the first event does not matter (a read that starts near the end without a cursor).
 *
 * `items` are all events of the range, whatever their type: a read that filters by type must look
 * for the gap before it filters.
 */
export function untilGap(
  items: readonly EventItem[],
  expected: number | null,
  now: number,
): { items: EventItem[]; waiting: boolean } {
  let next = expected;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as EventItem;
    if (next !== null && item.seq !== next) {
      const age = now - Date.parse(item.ts);
      // An unreadable ts counts as old: it cannot hold the cursor forever.
      if (!(age > EVENT_GAP_WAIT_MS) && !Number.isNaN(age)) {
        return { items: items.slice(0, i), waiting: true };
      }
    }
    next = item.seq + 1;
  }
  return { items: [...items], waiting: false };
}
