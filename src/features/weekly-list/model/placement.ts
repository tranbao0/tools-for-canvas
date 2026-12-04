/**
 * Where each item shows. Every item lands in at most one place. See docs/design.md, decisions 6 and 9.
 */
import { plainDateOf, parseInstant } from './time';
import type { Item, ItemState } from './types';

export type PastDueList = 'items' | 'older';
/** Done work of the shown span, or older done work under its own folded line. */
export type DoneList = 'items' | 'older';
export type NoDueDateList = 'items' | 'doneUndated';

export type Slot =
  | { group: 'past_due'; list: PastDueList }
  /** `lookAhead`: the item is tomorrow and the shown span ends today. */
  | { group: 'day'; date: string; lookAhead: boolean }
  | { group: 'no_due_date'; list: NoDueDateList }
  | { group: 'done'; list: DoneList; lookAhead: boolean };

export interface PlacementContext {
  timeZone: string;
  now: Temporal.Instant;
  /** Past-due items before this instant collapse under "N older". */
  olderBefore: Temporal.Instant;
  today: Temporal.PlainDate;
  tomorrow: Temporal.PlainDate;
  spanStart: Temporal.PlainDate;
  spanEnd: Temporal.PlainDate;
  isCurrentSpan: boolean;
  /** The past-due horizon of a course, or of items with no known course. */
  horizonFor(courseId: string | null): Temporal.Instant;
}

const { compare: compareDates } = Temporal.PlainDate;
const { compare: compareInstants } = Temporal.Instant;

export function isInSpan(date: Temporal.PlainDate, context: PlacementContext): boolean {
  return compareDates(date, context.spanStart) >= 0 && compareDates(date, context.spanEnd) <= 0;
}

/** The shown span ends before today. */
function isPastSpan(context: PlacementContext): boolean {
  return compareDates(context.spanEnd, context.today) < 0;
}

/** Tomorrow in the span that starts today, when that span ends today. */
export function isLookAheadDate(date: Temporal.PlainDate, context: PlacementContext): boolean {
  return (
    context.isCurrentSpan &&
    date.equals(context.tomorrow) &&
    compareDates(context.tomorrow, context.spanEnd) > 0
  );
}

/**
 * No due date, in the span that starts today only. A done item goes under "N done", except one with a
 * warning chip: it goes to Done, so the warning count on the Done header covers it.
 */
function undatedSlot(
  item: Item,
  state: ItemState,
  hasWarning: boolean,
  context: PlacementContext,
): Slot | null {
  if (!context.isCurrentSpan || item.isReminder || item.handIn === 'none') return null;
  switch (state) {
    case 'done':
      return hasWarning
        ? { group: 'done', list: 'items', lookAhead: false }
        : { group: 'no_due_date', list: 'doneUndated' };
    case 'open':
      return { group: 'no_due_date', list: 'items' };
  }
}

/** A reminder that is not done shows only on its day, and never in Past due. */
function reminderSlot(date: Temporal.PlainDate, context: PlacementContext): Slot | null {
  const lookAhead = isLookAheadDate(date, context);
  return isInSpan(date, context) || lookAhead
    ? { group: 'day', date: date.toString(), lookAhead }
    : null;
}

/**
 * A done item of the span, or of tomorrow after a one-day span, is in Done. Other done work inside
 * the Past due horizon is under the folded older line of Done, so work that a student marks done
 * never looks lost: the work before the span, and in a span that ended before today also the work
 * that is overdue and dated after the span, which Past due shows in every span. A done item with
 * a warning chip stays in Done in the span that starts today, so the warning count covers it.
 */
function doneSlot(
  due: Temporal.Instant,
  date: Temporal.PlainDate,
  hasWarning: boolean,
  item: Item,
  context: PlacementContext,
): Slot | null {
  if (isInSpan(date, context)) return { group: 'done', list: 'items', lookAhead: false };
  if (isLookAheadDate(date, context)) return { group: 'done', list: 'items', lookAhead: true };
  if (compareInstants(due, context.horizonFor(item.courseId)) < 0) return null;
  const before = compareDates(date, context.spanStart) < 0;
  if (!before && compareInstants(due, context.now) >= 0) return null;
  const warned = context.isCurrentSpan && hasWarning;
  return { group: 'done', list: warned ? 'items' : 'older', lookAhead: false };
}

function pastDueSlot(due: Temporal.Instant, item: Item, context: PlacementContext): Slot | null {
  if (compareInstants(due, context.horizonFor(item.courseId)) < 0) return null;
  return {
    group: 'past_due',
    list: compareInstants(due, context.olderBefore) < 0 ? 'older' : 'items',
  };
}

/**
 * The one place of an item, or `null` when it does not show in this view.
 * `hasWarning` is true for a done item with a warning chip.
 */
export function slotFor(
  item: Item,
  state: ItemState,
  hasWarning: boolean,
  context: PlacementContext,
  parsedDue?: Temporal.Instant | null,
  parsedDate?: Temporal.PlainDate | null,
): Slot | null {
  const due = parsedDue !== undefined ? parsedDue : parseInstant(item.due);
  if (due === null) return undatedSlot(item, state, hasWarning, context);
  const date = parsedDate ?? plainDateOf(due, context.timeZone);
  if (state === 'done') return doneSlot(due, date, hasWarning, item, context);
  if (item.isReminder) return reminderSlot(date, context);
  const lookAhead = isLookAheadDate(date, context);
  const overdue = compareInstants(due, context.now) < 0;
  // In a span that ended before today, work dated inside it stays on its day, so the span does
  // not look empty. Every other overdue item is in Past due, in any span.
  const staysOnItsDay = overdue && isInSpan(date, context) && isPastSpan(context);
  if (overdue && !staysOnItsDay) return pastDueSlot(due, item, context);
  return isInSpan(date, context) || lookAhead
    ? { group: 'day', date: date.toString(), lookAhead }
    : null;
}

export function isLookAheadSlot(slot: Slot): boolean {
  return (slot.group === 'day' || slot.group === 'done') && slot.lookAhead;
}
