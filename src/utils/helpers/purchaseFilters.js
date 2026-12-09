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

/** Indian financial year (1 April – 31 March) of an IST date, e.g. { start: "2026-04-01", end: "2027-03-31", label: "2026-27" } */
export const getFinancialYear = (at = new Date()) => {
  const ist = new Date(new Date(at).getTime() + 330 * 60 * 1000); // IST wall clock in UTC fields
  const year = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return {
    start: `${year}-04-01`,
    end: `${year + 1}-03-31`,
    label: `${year}-${String((year + 1) % 100).padStart(2, "0")}`,
  };
};

/**
 * A vendor's invoice number may be used on only one receipt per financial year (the vendor's
 * numbering restarts each April). The year is taken from the date a receipt is saved (its
 * created_at; `at` for the one being saved now). Numbers compare trimmed and case-insensitive.
 *
 * Call inside the save's transaction, before writing: the advisory lock makes a second save of
 * the same vendor + number wait for the first to commit, then see it.
 * Throws BadRequestError when another receipt (not `excludeId`) already has the number.
 */
export const assertInvoiceUniqueForVendorFY = async (
  client,
  { purchaseId, invoiceNo, excludeId = null, at = new Date() }
) => {
  const invoice = String(invoiceNo ?? "").trim();
  if (!invoice) return;

  const { rows: vendorRows } = await client.query(
    `SELECT p.vendor_id, v.vendor_name
     FROM public.purchases p
     LEFT JOIN public.vendors_data v ON v.id = p.vendor_id
     WHERE p.id = $1`,
    [purchaseId]
  );
  const vendor = vendorRows[0];
  if (!vendor?.vendor_id) return; // no vendor on the PO: nothing to compare against

  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    `purchase-invoice:${vendor.vendor_id}:${invoice.toLowerCase()}`,
  ]);

  const fy = getFinancialYear(at);
  const { rows } = await client.query(
    `SELECT m.id
     FROM public.material_received_information m
     JOIN public.purchases p ON p.id = m.purchase_id
     WHERE p.vendor_id = $1
       AND LOWER(BTRIM(m.invoice_no::text)) = LOWER($2)
       AND ${istDate("m.created_at")} BETWEEN $3::date AND $4::date
       AND ($5::bigint IS NULL OR m.id <> $5::bigint)
     ORDER BY m.id
     LIMIT 1`,
    [vendor.vendor_id, invoice, fy.start, fy.end, excludeId]
  );

  if (rows.length) {
    throw new BadRequestError(
      `Invoice ${invoice} is already recorded for ${vendor.vendor_name || "this vendor"} in FY ${fy.label} (MR #${rows[0].id}). Invoice numbers must be unique per vendor within a financial year.`
    );
  }
};
