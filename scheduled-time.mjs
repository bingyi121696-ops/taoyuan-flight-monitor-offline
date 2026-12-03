const interval = 30 * 60_000;
const slots = 336;

export function parseScheduledTime(text) {
  const format = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/;
  if (!format.test(text)) throw new Error('Expected ISO time with explicit time zone');
  const time = Date.parse(text);
  const calendar = text.slice(0, 10);
  if (!Number.isFinite(time) || Number(text.slice(11, 13)) > 23 ||
      new Date(Date.parse(calendar + 'T00:00:00Z')).toISOString().slice(0, 10) !== calendar) {
    throw new Error('Invalid ISO time');
  }
  return time;
}

export function slotTime(trialStart, scheduledSlot) {
  const start = parseScheduledTime(trialStart);
  const slot = parseScheduledTime(scheduledSlot);
  if (start % interval || (slot - start) % interval ||
      slot < start || slot >= start + slots * interval) throw new Error('Invalid trial slot');
  return { start, slot };
}
