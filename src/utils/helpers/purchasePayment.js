// Purchase Summary payment rules for one receipt row (material_received_information).
// Same rules as computeReceiptMetrics in the frontend's PurchaseSummary.jsx: change both together.
// Used by the Purchase Summary (purchase.service.js) and the admin receiving stage (purchaseAdmin.service.js).

// Numeric value from a jsonb text field, NULL when it is not a number
const jsonNumber = (expr) =>
  `(CASE WHEN (${expr}) ~ '^\\s*-?[0-9]+(\\.[0-9]+)?\\s*$' THEN (${expr})::numeric END)`;

/** SQL expressions for one receipt row alias (default `mr`) */
export const paymentSql = (mr = "mr") => {
  // Invoice value: only Tally's purchase voucher amount; NULL until Tally sends it
  const tallyAmount = jsonNumber(`${mr}.purchase_details_tally->'receiving_details'->>'amount'`);

  // Tally CN/DN note: under cn_dn_details when that is an object, else at the top level
  const tallyNote = `(CASE
  WHEN jsonb_typeof(${mr}.purchase_details_tally->'cn_dn_details') = 'object'
    THEN ${mr}.purchase_details_tally->'cn_dn_details'->'cn_dn_details_from_tally'
  ELSE ${mr}.purchase_details_tally->'cn_dn_details_from_tally'
END)`;
  const noteType = `BTRIM(COALESCE(${tallyNote}->>'document_type', ''))`;
  const noteIsCredit = `(${noteType} ~* 'credit' OR ${noteType} ~* '^cn\\y' OR ${noteType} ~* '^c/n\\y')`;
  const noteAmount = `COALESCE(${jsonNumber(`${tallyNote}->>'credit_debit_note_amount'`)}, 0)`;

  // Payments made: entries are numbers, numeric strings or { amount } / { value } objects
  const totalPaid = `COALESCE((
  SELECT SUM(COALESCE(CASE jsonb_typeof(e)
    WHEN 'number' THEN (e #>> '{}')::numeric
    WHEN 'string' THEN ${jsonNumber("e #>> '{}'")}
    WHEN 'object' THEN ${jsonNumber("COALESCE(e->>'amount', e->>'value')")}
  END, 0))
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(${mr}.payment_history) = 'array' THEN ${mr}.payment_history ELSE '[]'::jsonb END
  ) e
), 0)`;

  // Balance = invoice value + CN - DN - TDS - payments; this is everything after the invoice value
  const adjustments = `(
  COALESCE(${mr}.cn, 0) + (CASE WHEN ${noteIsCredit} THEN ${noteAmount} ELSE 0 END)
  - COALESCE(${mr}.dn, 0)
  - (CASE WHEN ${noteType} <> '' AND NOT ${noteIsCredit} THEN ${noteAmount} ELSE 0 END)
  - COALESCE(${mr}.tds, 0)
  - ${totalPaid}
)`;

  // Balance of a receipt; NULL until Tally sends the invoice amount
  const balance = `(${tallyAmount} + ${adjustments})`;
  // Balance is known and nothing is left to pay (overpaid counts too)
  const balanceCleared = `COALESCE(ROUND(${balance}, 2) <= 0, false)`;
  // Marked paid by hand (an automatic stamp has auto = true)
  const manuallyPaid = `(${mr}.paid_info IS NOT NULL AND ${mr}.paid_info->>'auto' IS DISTINCT FROM 'true')`;
  // Paid = marked by hand, or the balance is cleared. Decided from the data, so a balance
  // that reaches 0 by any route (payment, TDS, CN/DN or invoice amount from Tally) counts
  const isPaid = `(${manuallyPaid} OR ${balanceCleared})`;

  return { tallyAmount, adjustments, balance, balanceCleared, manuallyPaid, isPaid };
};
