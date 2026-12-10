// Purchase CN/DN: when received quantity differs from dispatched quantity, Accounts must raise
// a note in Tally. Received more than dispatched -> Credit Note; received less -> Debit Note.
// Nothing is stored for this: the SQL below works it out from the receipt row `m`
// (material_received_information), so a later quantity correction is picked up as well.
// The note itself arrives from Tally (POST /purchase/get-credit-debit-note-from-tally), which
// writes purchase_details_tally.cn_dn_details and so moves the receipt from Pending to History.

import { TODAY_IST, istDate } from "./purchaseFilters.js";

/** A difference this small (MT) or smaller needs no note */
export const CN_DN_TOLERANCE_MT = 0.01;

/**
 * Receipts received before this IST date never show as pending (they predate the feature);
 * notes Tally sends for them still show in History. Override with PURCHASE_CN_DN_START_DATE.
 */
export const CN_DN_START_DATE = /^\d{4}-\d{2}-\d{2}$/.test(process.env.PURCHASE_CN_DN_START_DATE || "")
  ? process.env.PURCHASE_CN_DN_START_DATE
  : "2026-12-10";

// Numeric value from a jsonb text field, NULL when it is not a number
const jsonNumber = (expr) =>
  `(CASE WHEN (${expr}) ~ '^\\s*-?[0-9]+(\\.[0-9]+)?\\s*$' THEN (${expr})::numeric END)`;

/** SQL expressions for one receipt row alias (default `m`) */
export const cnDnSql = (m = "m") => {
  const isReplacement = `(${m}.status = 'Replacement')`;

  // Replacement rows: dispatch in geo_tagged_images (older rows: replacement_material_information),
  // receipt in replacement_material_information.inhouse_replacement_info. Their
  // material_received_qty_mt is the replacement quantity asked for, not what arrived.
  const dispatchedMt = `(CASE WHEN ${isReplacement} THEN COALESCE(
      ${jsonNumber(`${m}.geo_tagged_images->'dispatch_info'->>'dispatched_quantity'`)},
      ${jsonNumber(`${m}.replacement_material_information->'dispatch_info'->>'dispatched_quantity'`)}
    ) ELSE ${m}.dispatched_quantity::numeric END)`;
  const receivedMt = `(CASE WHEN ${isReplacement}
      THEN ${jsonNumber(`${m}.replacement_material_information->'inhouse_replacement_info'->>'material_received_qty'`)}
      WHEN ${m}.material_received_actual_date IS NOT NULL THEN ${m}.material_received_qty_mt::numeric
    END)`;
  const differenceMt = `ROUND(${receivedMt} - ${dispatchedMt}, 3)`;

  // Expected note: CN when more arrived, DN when less; NULL when none is needed (or not received)
  const expectedType = `(CASE
      WHEN ${m}.material_received_actual_date IS NULL OR ${dispatchedMt} IS NULL OR ${receivedMt} IS NULL THEN NULL
      WHEN ${differenceMt} > ${CN_DN_TOLERANCE_MT} THEN 'CN'
      WHEN ${differenceMt} < -${CN_DN_TOLERANCE_MT} THEN 'DN'
    END)`;

  // Due by the last day (IST) of the month the material was received
  const dueDate = `((date_trunc('month', ${m}.material_received_actual_date AT TIME ZONE 'Asia/Kolkata')
      + interval '1 month' - interval '1 day')::date)`;

  // Tally note: under cn_dn_details when that is an object, else at the top level (older rows).
  // Credit/debit detection matches PAYMENT_NOTE_IS_CREDIT in purchase.service.js.
  const note = `(CASE
      WHEN jsonb_typeof(${m}.purchase_details_tally->'cn_dn_details') = 'object'
        THEN ${m}.purchase_details_tally->'cn_dn_details'
      ELSE ${m}.purchase_details_tally
    END)`;
  const noteDetails = `(${note}->'cn_dn_details_from_tally')`;
  const noteTypeText = `BTRIM(COALESCE(${noteDetails}->>'document_type', ''))`;
  const noteType = `(CASE
      WHEN ${noteDetails} IS NULL OR jsonb_typeof(${noteDetails}) <> 'object' THEN NULL
      WHEN ${noteTypeText} ~* 'credit' OR ${noteTypeText} ~* '^cn\\y' OR ${noteTypeText} ~* '^c/n\\y' THEN 'CN'
      ELSE 'DN'
    END)`;
  const issuedAt = `(NULLIF(${note}->>'cn_or_dn_issue_timestamp', '')::timestamptz)`;
  const isIssued = `(${noteType} IS NOT NULL OR ${issuedAt} IS NOT NULL)`;

  return {
    dispatchedMt,
    receivedMt,
    differenceMt,
    expectedType,
    dueDate,
    noteDetails,
    noteType,
    noteUrl: `(${note}->>'cn_dn_document_url')`,
    issuedAt,
    isIssued,
    // Pending: a note is due, none from Tally yet, received on/after the start date
    isPending: `(${expectedType} IS NOT NULL AND NOT ${isIssued}
      AND ${istDate(`${m}.material_received_actual_date`)} >= '${CN_DN_START_DATE}'::date)`,
    isOverdue: `(${TODAY_IST} > ${dueDate})`,
  };
};
