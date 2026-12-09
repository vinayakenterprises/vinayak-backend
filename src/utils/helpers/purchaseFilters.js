// Shared filters for the purchase dashboards (Purchase Executive, Purchase Process Coordinator,
// Data Entry Operator) and the Purchase Admin dashboard.
// Dates arrive as "YYYY-MM-DD" (IST); both bounds are inclusive whole IST days.

import { BadRequestError } from "../../errors/customErrors.js";

export const isIsoDate = (value) =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());

/** SQL: a timestamp(tz) expression as its IST calendar date */
export const istDate = (expr) => `((${expr}) AT TIME ZONE 'Asia/Kolkata')::date`;

/** SQL: today's date in IST */
export const TODAY_IST = `(now() AT TIME ZONE 'Asia/Kolkata')::date`;

// SQL on a replacement row `m` (material_received_information, status 'Replacement')
// Replacement row lifecycle: raised -> dispatched -> received in-house -> inspected
export const REPLACEMENT_PLANNED_DATE = `COALESCE(
  NULLIF(m.quality_information->>'replacement_planned_date', ''),
  to_char(m.material_received_planned_date AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')
)`;
export const REPLACEMENT_STATE = `(CASE
  WHEN m.quality_information->>'status' IN ('Okay', 'Not Okay') THEN 'Inspected'
  WHEN m.replacement_material_information ? 'inhouse_replacement_info' THEN 'Received'
  WHEN COALESCE(m.geo_tagged_images ? 'dispatch_info', false)
    OR COALESCE(m.replacement_material_information ? 'dispatch_info', false) THEN 'In Transit'
  ELSE 'Awaiting Dispatch'
END)`;
export const REPLACEMENT_OVERDUE = `(m.quality_information->>'status' IS NULL
  AND NOT COALESCE(m.replacement_material_information ? 'inhouse_replacement_info', false)
  AND ${REPLACEMENT_PLANNED_DATE} IS NOT NULL
  AND (${REPLACEMENT_PLANNED_DATE})::date < ${TODAY_IST})`;

/**
 * Reads { from, to } from a request (body first, then query). Malformed dates are ignored;
 * from later than to is a 400.
 */
export const readDateRange = (req) => {
  const pick = (key) => {
    const value = req.body?.[key] ?? req.query?.[key];
    return isIsoDate(value) ? value.trim() : null;
  };
  const from = pick("from");
  const to = pick("to");
  if (from && to && from > to) {
    throw new BadRequestError("'from' date must be on or before the 'to' date");
  }
  return { from, to };
};

/**
 * " AND <IST date of column> >= $n::date AND ... <= $m::date" for the given range, pushing the
 * values onto `values` (so the placeholders follow whatever is already there). Empty string when
 * no range is set. `column` is a SQL timestamp expression.
 */
export const dateRangeCondition = (column, { from, to } = {}, values) => {
  let sql = "";
  if (from) {
    values.push(from);
    sql += ` AND ${istDate(column)} >= $${values.length}::date`;
  }
  if (to) {
    values.push(to);
    sql += ` AND ${istDate(column)} <= $${values.length}::date`;
  }
  return sql;
};

/** Numbers from an aggregate row: pg returns numeric/bigint as strings */
export const toSummary = (row = {}) =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => {
      if (value === null || value === undefined) return [key, 0];
      const n = Number(value);
      return [key, Number.isFinite(n) ? n : value];
    })
  );
