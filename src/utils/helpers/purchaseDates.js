// Turns the date-only values the purchase forms send ("YYYY-MM-DD", IST) into timestamps.
// Without this, "2026-12-08" is stored as midnight UTC and loses the time of day.

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export const isDateOnly = (value) => typeof value === "string" && DATE_ONLY.test(value.trim());

/** Today's date in IST as "YYYY-MM-DD" */
export const todayIstDate = (now = new Date()) =>
  now.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/**
 * Material receipt time for material_received_actual_date.
 * - today's date (the usual case): the exact submission time
 * - an earlier date (form filled in later): 09:30 IST, the start of that working day
 * - a full timestamp: kept as sent; empty: null (caller falls back to CURRENT_TIMESTAMP)
 */
export const toReceivedAt = (value, now = new Date()) => {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const text = String(value).trim();
  if (!isDateOnly(text)) return text;
  if (text === todayIstDate(now)) return now.toISOString();
  return `${text}T09:30:00+05:30`;
};

/** A planned date ("YYYY-MM-DD") is due by the end of that day in IST */
export const toPlannedDueAt = (value) => {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const text = String(value).trim();
  return isDateOnly(text) ? `${text}T23:59:59+05:30` : text;
};
