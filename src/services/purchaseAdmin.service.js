// Read-only purchase reporting for the Admin dashboard ("Purchase Overview").
// Every money value comes from Tally (purchase_details_tally); nothing is calculated here.
import pool from "../config/database.js";
import {
  REPLACEMENT_OVERDUE,
  REPLACEMENT_PLANNED_DATE,
  REPLACEMENT_STATE,
  TODAY_IST,
  isIsoDate,
  istDate,
} from "../utils/helpers/purchaseFilters.js";
import {
  collectPoDocuments,
  collectReceiptDocuments,
  countDocuments,
} from "../utils/helpers/purchaseDocuments.js";
import { paymentSql } from "../utils/helpers/purchasePayment.js";
import { BadRequestError, NotFoundError } from "../errors/customErrors.js";

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 10;

// A received consignment row (replacement rows hold replacement quantities and are left out)
const IS_CONSIGNMENT = `m.status IS DISTINCT FROM 'Replacement'`;
const IS_RECEIVED = `m.material_received_actual_date IS NOT NULL`;

// Numeric value from a jsonb text field, NULL when it is not a number
const jsonNumber = (expr) =>
  `(CASE WHEN (${expr}) ~ '^\\s*-?[0-9]+(\\.[0-9]+)?\\s*$' THEN (${expr})::numeric END)`;

const TALLY_RECEIVING = `m.purchase_details_tally->'receiving_details'`;
const HAS_TALLY_RECEIVING = `COALESCE(jsonb_typeof(${TALLY_RECEIVING}) = 'object' AND ${TALLY_RECEIVING} <> '{}'::jsonb, false)`;
const TALLY_AMOUNT = jsonNumber(`${TALLY_RECEIVING}->>'amount'`);
// CN/DN note: stored nested under cn_dn_details (newer rows) or at the top level (older rows)
const TALLY_CN_DN = `COALESCE(
  m.purchase_details_tally->'cn_dn_details'->'cn_dn_details_from_tally',
  m.purchase_details_tally->'cn_dn_details_from_tally'
)`;
const TALLY_CN_DN_URL = `COALESCE(
  m.purchase_details_tally->'cn_dn_details'->>'cn_dn_document_url',
  m.purchase_details_tally->>'cn_dn_document_url'
)`;


// Material receive TAT: planned = the date entered on the PO (consignment copy only if the PO has none)
const RECEIVE_PLANNED_DATE = `COALESCE(p.material_receive_date, ${istDate("m.material_received_planned_date")})`;
// Planned dates earlier than the PO itself are test/placeholder values (e.g. 1989): never count them as late
const PLANNED_DATE_SUSPECT = `(${RECEIVE_PLANNED_DATE} IS NOT NULL
  AND ${RECEIVE_PLANNED_DATE} < ${istDate("p.created_at")})`;
const LATE_DAYS = `(CASE
  WHEN ${RECEIVE_PLANNED_DATE} IS NULL OR ${PLANNED_DATE_SUSPECT} THEN NULL
  ELSE GREATEST(0,
    COALESCE(${istDate("m.material_received_actual_date")}, ${TODAY_IST})
    - ${RECEIVE_PLANNED_DATE})
END)`;

// sent_for_po_at carries a zone; po_completed_at is a UTC wall-clock value without one
const SENT_FOR_PO_AT = `(NULLIF(p.accounts_info->>'sent_for_po_at', ''))::timestamptz`;
const PO_COMPLETED_AT = `((NULLIF(p.accounts_info->>'po_completed_at', ''))::timestamp AT TIME ZONE 'UTC')`;

// Dropdown lists for the filter bars (vendors, buyers, materials, purities); never filtered
const FILTER_OPTIONS_SQL = `SELECT
     COALESCE((SELECT json_agg(json_build_object('id', v.id, 'name', v.vendor_name) ORDER BY v.vendor_name)
       FROM vendors_data v WHERE EXISTS (SELECT 1 FROM purchases p WHERE p.vendor_id = v.id)), '[]') AS vendors,
     COALESCE((SELECT json_agg(DISTINCT p.purchased_by) FROM purchases p
       WHERE NULLIF(trim(p.purchased_by), '') IS NOT NULL), '[]') AS buyers,
     COALESCE((SELECT json_agg(DISTINCT trim(p.material)) FROM purchases p
       WHERE NULLIF(trim(p.material), '') IS NOT NULL), '[]') AS materials,
     -- Distinct purities, lowest first (numeric values before any non-numeric text)
     COALESCE((SELECT json_agg(x.purity ORDER BY x.num NULLS LAST, x.purity)
       FROM (SELECT DISTINCT trim(p.purity) AS purity,
               CASE WHEN trim(p.purity) ~ '^[0-9]+(\\.[0-9]+)?$' THEN trim(p.purity)::numeric END AS num
             FROM purchases p WHERE NULLIF(trim(p.purity), '') IS NOT NULL) x), '[]') AS purities`;

const PO_STAGE = `(CASE
  WHEN p.order_status = 'Order Complete' THEN 'Completed'
  WHEN p.accounts_info ? 'po_completed_at' AND COALESCE(agg.consignments, 0) > 0 THEN 'Receiving'
  WHEN p.accounts_info ? 'po_completed_at' THEN 'PO Created'
  WHEN p.accounts_info ? 'sent_for_po_at' THEN 'Awaiting PO'
  ELSE 'Draft'
END)`;

const PO_AGGREGATES = `LEFT JOIN LATERAL (
  SELECT
    COUNT(*) FILTER (WHERE ${IS_CONSIGNMENT}) AS consignments,
    COALESCE(SUM(m.material_received_qty_mt) FILTER (WHERE ${IS_CONSIGNMENT} AND ${IS_RECEIVED}), 0) AS received_mt,
    COALESCE(SUM(m.dispatched_quantity) FILTER (WHERE m.status = 'Dispatched'), 0) AS in_transit_mt,
    MAX(m.material_received_actual_date) FILTER (WHERE ${IS_CONSIGNMENT}) AS last_received_at,
    COUNT(*) FILTER (WHERE m.status = 'Replacement') AS replacements,
    COALESCE(SUM(${TALLY_AMOUNT}) FILTER (WHERE ${IS_CONSIGNMENT}), 0) AS tally_amount
  FROM material_received_information m
  WHERE m.purchase_id = p.id
) agg ON true`;

const RECEIPT_STATE = `(CASE
  WHEN m.status = 'Dispatched' THEN 'In Transit'
  WHEN ${IS_RECEIVED} THEN 'Received'
  ELSE 'Awaiting Receipt'
END)`;

// Receiving stage of a consignment, worked out from its own row and its replacement row
// (alias rc, joined through quality_information.child_mrid). First match wins.
// A pending CN/DN counts as Payment Stage. Rejected without replacement and Full replacements
// are final (Order Completed); a Partial replacement goes on to Tally and payment for the kept MT.
const RECEIPT_PAYMENT = paymentSql("m");
const QUALITY_STATUS = `m.quality_information->>'status'`;
const NOT_OKAY_DETAILS = `m.quality_information->'not_okay_details'`;
const RECEIPT_STAGE = `(CASE
  WHEN m.status = 'Dispatched' OR NOT ${IS_RECEIVED} THEN (CASE
    WHEN ${RECEIVE_PLANNED_DATE} IS NOT NULL AND NOT ${PLANNED_DATE_SUSPECT}
     AND ${RECEIVE_PLANNED_DATE} <= ${TODAY_IST} THEN 'Receiving Stage'
    ELSE 'Dispatched'
  END)
  WHEN ${QUALITY_STATUS} IS DISTINCT FROM 'Okay' AND ${QUALITY_STATUS} IS DISTINCT FROM 'Not Okay'
    THEN 'Receiving Completed'
  WHEN ${QUALITY_STATUS} = 'Not Okay' AND ${NOT_OKAY_DETAILS}->>'replacement_raised' IS DISTINCT FROM 'true'
    THEN 'Order Completed'
  WHEN ${QUALITY_STATUS} = 'Not Okay' AND rc.quality_information->>'status' IS DISTINCT FROM 'Okay'
   AND rc.quality_information->>'status' IS DISTINCT FROM 'Not Okay' THEN 'Quality Stage'
  WHEN ${QUALITY_STATUS} = 'Not Okay' AND ${NOT_OKAY_DETAILS}->>'replacement_type' = 'Full' THEN 'Order Completed'
  WHEN NOT ${HAS_TALLY_RECEIVING} THEN 'Quality Completed'
  WHEN ${RECEIPT_PAYMENT.isPaid} THEN 'Order Completed'
  ELSE 'Payment Stage'
END)`;
// Status filter values -> stage label
const RECEIPT_STAGE_FILTERS = {
  dispatched: "Dispatched",
  receiving_stage: "Receiving Stage",
  receiving_completed: "Receiving Completed",
  quality_stage: "Quality Stage",
  quality_completed: "Quality Completed",
  payment_stage: "Payment Stage",
  order_completed: "Order Completed",
};
// The replacement row raised for a Not Okay consignment
const RECEIPT_REPLACEMENT_JOIN = `LEFT JOIN material_received_information rc
  ON rc.id::text = NULLIF(m.quality_information->>'child_mrid', '')`;

const toPagination = (page, pageSize, totalItems) => {
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  return {
    page,
    pageSize,
    totalItems,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
  };
};

const readPaging = ({ page, limit }) => {
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(limit, 10) || DEFAULT_PAGE_SIZE));
  return { page: safePage, pageSize: safeLimit, offset: (safePage - 1) * safeLimit };
};


/** Collects WHERE clauses and positional params */
class Filters {
  constructor() {
    this.clauses = [];
    this.params = [];
  }

  // Values bind to :v tokens in order (a bare "?" is the jsonb key-exists operator)
  add(clause, ...values) {
    let sql = clause;
    values.forEach((value) => {
      this.params.push(value);
      sql = sql.replace(":v", `$${this.params.length}`);
    });
    this.clauses.push(sql);
  }

  get where() {
    return this.clauses.length ? `WHERE ${this.clauses.join(" AND ")}` : "";
  }

  // Positional placeholder for the next extra param (LIMIT / OFFSET)
  next(value) {
    this.params.push(value);
    return `$${this.params.length}`;
  }
}

/**
 * Overview / TAT scope: POs created in [from, to] (IST dates, either end optional) with the given
 * purity. Consignments, replacements and Tally receipts follow their PO. Returns a SQL condition
 * on alias p ("TRUE" when nothing is set) and its positional params.
 */
const poScope = ({ from, to, purity } = {}) => {
  const clauses = [];
  const params = [];
  if (isIsoDate(from)) {
    params.push(from);
    clauses.push(`${istDate("p.created_at")} >= $${params.length}::date`);
  }
  if (isIsoDate(to)) {
    params.push(to);
    clauses.push(`${istDate("p.created_at")} <= $${params.length}::date`);
  }
  if (typeof purity === "string" && purity.trim()) {
    params.push(purity.trim());
    clauses.push(`trim(p.purity) = $${params.length}`);
  }
  return { sql: clauses.length ? `(${clauses.join(" AND ")})` : "TRUE", params };
};

const addCommonFilters = (filters, { search, vendor_id: vendorId, purity, from, to }, { dateColumn, searchColumns }) => {
  const term = typeof search === "string" ? search.trim() : "";
  if (term) {
    filters.params.push(`%${term}%`);
    const ref = `$${filters.params.length}`;
    filters.clauses.push(`(${searchColumns.map((col) => `${col} ILIKE ${ref}`).join(" OR ")})`);
  }
  const vendor = Number.parseInt(vendorId, 10);
  if (Number.isSafeInteger(vendor) && vendor > 0) filters.add("p.vendor_id = :v", vendor);
  // Purity is stored as text on the PO: exact match on the trimmed value
  if (typeof purity === "string" && purity.trim()) filters.add("trim(p.purity) = :v", purity.trim());
  if (isIsoDate(from)) filters.add(`${istDate(dateColumn)} >= :v::date`, from);
  if (isIsoDate(to)) filters.add(`${istDate(dateColumn)} <= :v::date`, to);
};

const runPagedQuery = async (selectSql, filters, paging, orderBy) => {
  const limitRef = filters.next(paging.pageSize);
  const offsetRef = filters.next(paging.offset);
  const { rows } = await pool.query(
    `SELECT *, COUNT(*) OVER() AS total_count FROM (${selectSql}) q
     ${orderBy}
     LIMIT ${limitRef} OFFSET ${offsetRef}`,
    filters.params
  );
  const totalItems = rows.length ? Number(rows[0].total_count) : 0;
  const data = rows.map(({ total_count, ...row }) => row);
  return { data, pagination: toPagination(paging.page, paging.pageSize, totalItems) };
};

class PurchaseAdminService {
  /** Only the filter dropdown lists (for screens that do not load the whole overview) */
  async getFilterOptions() {
    const { rows } = await pool.query(FILTER_OPTIONS_SQL);
    return rows[0];
  }

  async getOverview(query = {}) {
    const scope = poScope(query);
    const [poResult, consignmentResult, replacementResult, filterResult, materialResult] = await Promise.all([
      pool.query(
        `SELECT
           COUNT(*) AS total_pos,
           COUNT(*) FILTER (WHERE stage <> 'Completed') AS open_pos,
           COUNT(*) FILTER (WHERE stage = 'Draft') AS draft_pos,
           COUNT(*) FILTER (WHERE stage = 'Awaiting PO') AS awaiting_po,
           COUNT(*) FILTER (WHERE stage = 'PO Created') AS po_created,
           COUNT(*) FILTER (WHERE stage = 'Receiving') AS receiving,
           COUNT(*) FILTER (WHERE stage = 'Completed') AS completed,
           COALESCE(SUM(quantity), 0) AS total_ordered_mt,
           COALESCE(SUM(quantity) FILTER (WHERE stage = 'Draft'), 0) AS draft_mt,
           COALESCE(SUM(quantity) FILTER (WHERE stage = 'Awaiting PO'), 0) AS awaiting_po_mt,
           COALESCE(SUM(quantity) FILTER (WHERE stage = 'PO Created'), 0) AS po_created_mt,
           COALESCE(SUM(quantity) FILTER (WHERE stage = 'Receiving'), 0) AS receiving_mt,
           COALESCE(SUM(quantity) FILTER (WHERE stage = 'Completed'), 0) AS completed_mt,
           MIN(sent_for_po_at) FILTER (WHERE stage = 'Awaiting PO') AS oldest_awaiting_po_at,
           COALESCE(SUM(quantity) FILTER (WHERE stage <> 'Completed'), 0) AS open_ordered_mt,
           COALESCE(SUM(received_mt) FILTER (WHERE stage <> 'Completed'), 0) AS open_received_mt,
           COALESCE(SUM(GREATEST(quantity - received_mt, 0)) FILTER (WHERE stage <> 'Completed'), 0) AS open_pending_mt
         FROM (
           SELECT p.quantity, agg.received_mt, ${SENT_FOR_PO_AT} AS sent_for_po_at, ${PO_STAGE} AS stage
           FROM purchases p
           ${PO_AGGREGATES}
           WHERE ${scope.sql}
         ) s`,
        scope.params
      ),
      pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE m.status = 'Dispatched') AS in_transit_count,
           COALESCE(SUM(m.dispatched_quantity) FILTER (WHERE m.status = 'Dispatched'), 0) AS in_transit_mt,
           COUNT(*) FILTER (WHERE ${IS_RECEIVED} AND m.quality_information->>'status' IS NULL) AS quality_pending,
           COUNT(*) FILTER (WHERE m.quality_information->>'status' = 'Okay') AS quality_okay,
           COUNT(*) FILTER (WHERE m.quality_information->>'status' = 'Not Okay') AS quality_not_okay,
           COUNT(*) FILTER (WHERE ${HAS_TALLY_RECEIVING}) AS tally_entered,
           COUNT(*) FILTER (WHERE ${IS_RECEIVED} AND NOT ${HAS_TALLY_RECEIVING}) AS tally_awaiting,
           COALESCE(SUM(m.material_received_qty_mt)
             FILTER (WHERE ${IS_RECEIVED} AND m.quality_information->>'status' IS NULL), 0) AS quality_pending_mt,
           COALESCE(SUM(m.material_received_qty_mt)
             FILTER (WHERE m.quality_information->>'status' = 'Okay'), 0) AS quality_okay_mt,
           COALESCE(SUM(m.material_received_qty_mt)
             FILTER (WHERE m.quality_information->>'status' = 'Not Okay'), 0) AS quality_not_okay_mt,
           COALESCE(SUM(m.material_received_qty_mt) FILTER (WHERE ${HAS_TALLY_RECEIVING}), 0) AS tally_entered_mt,
           COALESCE(SUM(m.material_received_qty_mt)
             FILTER (WHERE ${IS_RECEIVED} AND NOT ${HAS_TALLY_RECEIVING}), 0) AS tally_awaiting_mt,
           COALESCE(SUM(${TALLY_AMOUNT}), 0) AS tally_amount,
           COALESCE(SUM(${jsonNumber(`${TALLY_CN_DN}->>'credit_debit_note_amount'`)})
             FILTER (WHERE ${TALLY_CN_DN}->>'document_type' ILIKE 'credit%'), 0) AS tally_credit_notes,
           COALESCE(SUM(${jsonNumber(`${TALLY_CN_DN}->>'credit_debit_note_amount'`)})
             FILTER (WHERE ${TALLY_CN_DN}->>'document_type' ILIKE 'debit%'), 0) AS tally_debit_notes
         FROM material_received_information m
         LEFT JOIN purchases p ON p.id = m.purchase_id
         WHERE ${IS_CONSIGNMENT} AND ${scope.sql}`,
        scope.params
      ),
      pool.query(
        `SELECT
           COUNT(*) AS total,
           COUNT(*) FILTER (WHERE state <> 'Inspected') AS open,
           COUNT(*) FILTER (WHERE overdue) AS overdue,
           COALESCE(SUM(qty) FILTER (WHERE state <> 'Inspected'), 0) AS open_mt
         FROM (
           SELECT ${REPLACEMENT_STATE} AS state, ${REPLACEMENT_OVERDUE} AS overdue,
                  m.material_received_qty_mt AS qty
           FROM material_received_information m
           LEFT JOIN purchases p ON p.id = m.purchase_id
           WHERE m.status = 'Replacement' AND ${scope.sql}
         ) r`,
        scope.params
      ),
      pool.query(FILTER_OPTIONS_SQL),
      // Same rules as open_pending_mt, split by material: the rows add up to the card's total
      pool.query(
        `SELECT
           material,
           COUNT(*) AS open_pos,
           COALESCE(SUM(quantity), 0) AS ordered_mt,
           COALESCE(SUM(received_mt), 0) AS received_mt,
           COALESCE(SUM(GREATEST(quantity - received_mt, 0)), 0) AS pending_mt
         FROM (
           SELECT COALESCE(NULLIF(trim(p.material), ''), 'Unspecified') AS material,
                  p.quantity, agg.received_mt, ${PO_STAGE} AS stage
           FROM purchases p
           ${PO_AGGREGATES}
           WHERE ${scope.sql}
         ) s
         WHERE stage <> 'Completed'
         GROUP BY material
         HAVING SUM(GREATEST(quantity - received_mt, 0)) > 0
         ORDER BY pending_mt DESC, material ASC`,
        scope.params
      ),
    ]);

    const po = poResult.rows[0];
    const consignment = consignmentResult.rows[0];
    const replacement = replacementResult.rows[0];
    const n = (value) => Number(value || 0);

    return {
      purchase_orders: {
        total: n(po.total_pos),
        total_ordered_mt: n(po.total_ordered_mt),
        open: n(po.open_pos),
        open_ordered_mt: n(po.open_ordered_mt),
        open_received_mt: n(po.open_received_mt),
        open_pending_mt: n(po.open_pending_mt),
        oldest_awaiting_po_at: po.oldest_awaiting_po_at,
        pending_by_material: materialResult.rows.map((row) => ({
          material: row.material,
          open_pos: n(row.open_pos),
          ordered_mt: n(row.ordered_mt),
          received_mt: n(row.received_mt),
          pending_mt: n(row.pending_mt),
        })),
        stages: {
          draft: n(po.draft_pos),
          awaiting_po: n(po.awaiting_po),
          po_created: n(po.po_created),
          receiving: n(po.receiving),
          completed: n(po.completed),
        },
        // Ordered MT of the POs in each stage
        stages_mt: {
          draft: n(po.draft_mt),
          awaiting_po: n(po.awaiting_po_mt),
          po_created: n(po.po_created_mt),
          receiving: n(po.receiving_mt),
          completed: n(po.completed_mt),
        },
      },
      consignments: {
        in_transit_count: n(consignment.in_transit_count),
        in_transit_mt: n(consignment.in_transit_mt),
        quality_pending: n(consignment.quality_pending),
        quality_okay: n(consignment.quality_okay),
        quality_not_okay: n(consignment.quality_not_okay),
        quality_pending_mt: n(consignment.quality_pending_mt),
        quality_okay_mt: n(consignment.quality_okay_mt),
        quality_not_okay_mt: n(consignment.quality_not_okay_mt),
      },
      replacements: {
        total: n(replacement.total),
        open: n(replacement.open),
        overdue: n(replacement.overdue),
        open_mt: n(replacement.open_mt),
      },
      tally: {
        entered: n(consignment.tally_entered),
        awaiting: n(consignment.tally_awaiting),
        entered_mt: n(consignment.tally_entered_mt),
        awaiting_mt: n(consignment.tally_awaiting_mt),
        amount: n(consignment.tally_amount),
        credit_notes: n(consignment.tally_credit_notes),
        debit_notes: n(consignment.tally_debit_notes),
      },
      filters: filterResult.rows[0],
    };
  }

  async getPurchaseOrders(query) {
    const paging = readPaging(query);
    const filters = new Filters();
    addCommonFilters(filters, query, {
      dateColumn: "p.created_at",
      searchColumns: [
        "v.vendor_name",
        "p.material",
        "p.id::text",
        "p.purchased_by",
        "p.accounts_info->'po_information_from_tally'->>'orderno'",
      ],
    });
    if (typeof query.buyer === "string" && query.buyer.trim()) {
      filters.add("p.purchased_by = :v", query.buyer.trim());
    }
    if (typeof query.material === "string" && query.material.trim()) {
      filters.add("trim(p.material) = :v", query.material.trim());
    }
    const stage = typeof query.stage === "string" ? query.stage : "";
    if (stage === "open") filters.add(`${PO_STAGE} <> 'Completed'`);
    else if (["Draft", "Awaiting PO", "PO Created", "Receiving", "Completed"].includes(stage)) {
      filters.add(`${PO_STAGE} = :v`, stage);
    }
    if (query.late_only === "true") {
      filters.add(`${PO_STAGE} <> 'Completed'
        AND p.material_receive_date IS NOT NULL
        AND p.material_receive_date >= ${istDate("p.created_at")}
        AND p.material_receive_date < ${TODAY_IST}`);
    }

    const selectSql = `
      SELECT
        p.id, p.purchase_type, p.vendor_id, v.vendor_name, p.material, p.purity,
        p.quantity, p.rate, to_char(p.material_receive_date, 'YYYY-MM-DD') AS material_receive_date,
        p.payment_terms, p.purchased_by,
        p.remarks, p.created_at, p.order_status,
        p.accounts_info->'po_information_from_tally'->>'orderno' AS po_order_no,
        p.accounts_info->'po_information_from_tally'->>'pdf_url' AS po_pdf_url,
        ${SENT_FOR_PO_AT} AS sent_for_po_at,
        ${PO_COMPLETED_AT} AS po_completed_at,
        ${PO_STAGE} AS stage,
        agg.consignments, agg.received_mt, agg.in_transit_mt, agg.last_received_at,
        agg.replacements, agg.tally_amount,
        GREATEST(p.quantity - agg.received_mt, 0) AS pending_mt,
        (p.material_receive_date IS NOT NULL
          AND p.material_receive_date < ${istDate("p.created_at")}) AS expected_date_suspect
      FROM purchases p
      LEFT JOIN vendors_data v ON v.id = p.vendor_id
      ${PO_AGGREGATES}
      ${filters.where}`;

    return runPagedQuery(selectSql, filters, paging, "ORDER BY created_at DESC, id DESC");
  }

  async getMaterialReceipts(query) {
    const paging = readPaging(query);
    const filters = new Filters();
    filters.add(IS_CONSIGNMENT);
    addCommonFilters(filters, query, {
      dateColumn: "m.created_at",
      searchColumns: ["v.vendor_name", "p.material", "m.id::text", "m.purchase_id::text", "m.invoice_no"],
    });
    const purchaseId = Number.parseInt(query.purchase_id, 10);
    if (Number.isSafeInteger(purchaseId) && purchaseId > 0) filters.add("m.purchase_id = :v", purchaseId);

    if (query.state === "in_transit") filters.add("m.status = 'Dispatched'");
    else if (query.state === "received") filters.add(IS_RECEIVED);
    else if (RECEIPT_STAGE_FILTERS[query.state]) {
      // The stage reads the replacement row, so this filter needs that join (added in the query below)
      filters.add(`${RECEIPT_STAGE} = :v`, RECEIPT_STAGE_FILTERS[query.state]);
    }

    if (query.quality === "pending") filters.add(`${IS_RECEIVED} AND m.quality_information->>'status' IS NULL`);
    else if (query.quality === "okay") filters.add("m.quality_information->>'status' = 'Okay'");
    else if (query.quality === "not_okay") filters.add("m.quality_information->>'status' = 'Not Okay'");

    if (query.late_only === "true") filters.add(`${LATE_DAYS} > 0`);

    const selectSql = `
      SELECT
        m.*, m.id AS receiving_id, m.id AS consignment_entry_id,
        v.vendor_name, p.vendor_id, p.material, p.purity, p.purchase_type,
        p.quantity AS po_quantity, p.created_at AS po_created_at,
        to_char(${RECEIVE_PLANNED_DATE}, 'YYYY-MM-DD') AS po_material_receive_date,
        p.accounts_info->'po_information_from_tally'->>'orderno' AS po_order_no,
        ${RECEIPT_STATE} AS receipt_state,
        ${RECEIPT_STAGE} AS receipt_stage,
        m.quality_information->>'status' AS quality_status,
        ${PLANNED_DATE_SUSPECT} AS planned_date_suspect,
        ${LATE_DAYS} AS late_days,
        ${HAS_TALLY_RECEIVING} AS has_tally
      FROM material_received_information m
      JOIN purchases p ON p.id = m.purchase_id
      LEFT JOIN vendors_data v ON v.id = p.vendor_id
      ${RECEIPT_REPLACEMENT_JOIN}
      ${filters.where}`;

    return runPagedQuery(selectSql, filters, paging, "ORDER BY created_at DESC, id DESC");
  }

  async getReplacements(query) {
    const paging = readPaging(query);
    const filters = new Filters();
    filters.add("m.status = 'Replacement'");
    addCommonFilters(filters, query, {
      dateColumn: "m.created_at",
      searchColumns: ["v.vendor_name", "p.material", "m.id::text", "m.purchase_id::text"],
    });
    const states = {
      awaiting_dispatch: "Awaiting Dispatch",
      in_transit: "In Transit",
      received: "Received",
      inspected: "Inspected",
    };
    if (states[query.state]) filters.add(`${REPLACEMENT_STATE} = :v`, states[query.state]);
    else if (query.state === "open") filters.add(`${REPLACEMENT_STATE} <> 'Inspected'`);
    else if (query.state === "overdue") filters.add(REPLACEMENT_OVERDUE);

    // A replacement that was itself rejected loses parent_mrid; find the parent through its child_mrid
    const selectSql = `
      SELECT
        m.id, m.purchase_id, m.rate, m.created_at AS raised_at,
        m.material_received_qty_mt AS replacement_qty_mt,
        m.quality_information, m.replacement_material_information, m.material_received_actual_date,
        m.geo_tagged_images->'dispatch_info' AS dispatch_info,
        COALESCE(NULLIF(m.quality_information->>'parent_mrid', '')::bigint, parent.id) AS parent_mrid,
        COALESCE(m.quality_information->>'replacement_type',
                 parent.quality_information->'not_okay_details'->>'replacement_type') AS replacement_type,
        ${REPLACEMENT_PLANNED_DATE} AS planned_date,
        ${REPLACEMENT_STATE} AS replacement_state,
        ${REPLACEMENT_OVERDUE} AS is_overdue,
        m.quality_information->>'status' AS quality_status,
        parent.quality_information->>'quality_report_pdf' AS parent_quality_report_pdf,
        v.vendor_name, p.vendor_id, p.material, p.purity
      FROM material_received_information m
      JOIN purchases p ON p.id = m.purchase_id
      LEFT JOIN vendors_data v ON v.id = p.vendor_id
      LEFT JOIN LATERAL (
        SELECT pm.id, pm.quality_information
        FROM material_received_information pm
        WHERE pm.quality_information->>'child_mrid' = m.id::text
        ORDER BY pm.id
        LIMIT 1
      ) parent ON true
      ${filters.where}`;

    return runPagedQuery(selectSql, filters, paging, "ORDER BY raised_at DESC, id DESC");
  }

  async getTallyReceipts(query) {
    const paging = readPaging(query);
    const filters = new Filters();
    filters.add(IS_CONSIGNMENT);
    filters.add(`(${IS_RECEIVED} OR ${HAS_TALLY_RECEIVING})`);
    addCommonFilters(filters, query, {
      dateColumn: "m.created_at",
      searchColumns: [
        "v.vendor_name",
        "p.material",
        "m.id::text",
        "m.purchase_id::text",
        "m.invoice_no",
        `${TALLY_RECEIVING}->>'voucherNumber'`,
        `${TALLY_RECEIVING}->>'vendorName'`,
        `${TALLY_RECEIVING}->>'itemName'`,
      ],
    });
    if (query.tally === "entered") filters.add(HAS_TALLY_RECEIVING);
    else if (query.tally === "awaiting") filters.add(`NOT ${HAS_TALLY_RECEIVING}`);

    const selectSql = `
      SELECT
        m.id, m.purchase_id, m.created_at, m.invoice_no, m.status,
        m.material_received_qty_mt, m.material_received_actual_date,
        v.vendor_name, p.vendor_id, p.material,
        ${HAS_TALLY_RECEIVING} AS has_tally,
        CASE WHEN ${HAS_TALLY_RECEIVING} THEN ${TALLY_RECEIVING} END AS tally_receiving,
        ${TALLY_AMOUNT} AS tally_amount,
        ${TALLY_CN_DN} AS tally_cn_dn,
        ${TALLY_CN_DN_URL} AS tally_cn_dn_url
      FROM material_received_information m
      JOIN purchases p ON p.id = m.purchase_id
      LEFT JOIN vendors_data v ON v.id = p.vendor_id
      ${filters.where}`;

    // Totals over every matching row, not only the current page
    const totalsParams = [...filters.params];
    const [paged, totals] = await Promise.all([
      runPagedQuery(selectSql, filters, paging, "ORDER BY created_at DESC, id DESC"),
      pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE has_tally) AS entered,
           COUNT(*) FILTER (WHERE NOT has_tally) AS awaiting,
           COALESCE(SUM(tally_amount), 0) AS amount
         FROM (${selectSql}) q`,
        totalsParams
      ),
    ]);
    const t = totals.rows[0];
    return {
      ...paged,
      totals: { entered: Number(t.entered), awaiting: Number(t.awaiting), amount: Number(t.amount) },
    };
  }

  /**
   * The few fields each TAT needs, for every PO / consignment / replacement, so the dashboard
   * counts on time vs late with the same working-hours rules as the tables (purchaseTats.js).
   */
  async getTatInputs(query = {}) {
    const scope = poScope(query);
    const [poResult, consignmentResult, replacementResult] = await Promise.all([
      pool.query(
        `SELECT p.id, p.created_at, ${SENT_FOR_PO_AT} AS sent_for_po_at, ${PO_COMPLETED_AT} AS po_completed_at,
                p.quantity AS qty
         FROM purchases p
         WHERE ${scope.sql}`,
        scope.params
      ),
      pool.query(
        `SELECT m.id, m.purchase_id, m.status, m.material_received_actual_date,
                COALESCE(m.material_received_qty_mt, m.dispatched_quantity) AS qty,
                p.created_at AS po_created_at,
                to_char(${RECEIVE_PLANNED_DATE}, 'YYYY-MM-DD') AS po_material_receive_date,
                m.quality_information->>'status' AS quality_status,
                m.quality_information->>'status_updated_at' AS quality_updated_at
         FROM material_received_information m
         JOIN purchases p ON p.id = m.purchase_id
         WHERE ${IS_CONSIGNMENT} AND ${scope.sql}`,
        scope.params
      ),
      pool.query(
        `SELECT m.id, m.purchase_id, m.material_received_actual_date,
                m.material_received_qty_mt AS qty,
                ${REPLACEMENT_PLANNED_DATE} AS planned_date,
                m.replacement_material_information->'inhouse_replacement_info'->>'material_receive_date_actual'
                  AS inhouse_received_at,
                m.quality_information->>'status' AS quality_status,
                m.quality_information->>'status_updated_at' AS quality_updated_at
         FROM material_received_information m
         LEFT JOIN purchases p ON p.id = m.purchase_id
         WHERE m.status = 'Replacement' AND ${scope.sql}`,
        scope.params
      ),
    ]);
    return {
      purchase_orders: poResult.rows,
      consignments: consignmentResult.rows,
      replacements: replacementResult.rows,
    };
  }

  async getVendorPerformance(query) {
    const paging = readPaging(query);
    const filters = new Filters();
    const term = typeof query.search === "string" ? query.search.trim() : "";
    if (term) filters.add("v.vendor_name ILIKE :v", `%${term}%`);

    const selectSql = `
      WITH po AS (
        SELECT p.vendor_id,
          COUNT(*) AS pos,
          COUNT(*) FILTER (WHERE p.order_status IS DISTINCT FROM 'Order Complete') AS open_pos,
          COALESCE(SUM(p.quantity), 0) AS ordered_mt
        FROM purchases p
        GROUP BY p.vendor_id
      ),
      c AS (
        SELECT p.vendor_id,
          COUNT(*) FILTER (WHERE ${IS_CONSIGNMENT}) AS consignments,
          COALESCE(SUM(m.material_received_qty_mt) FILTER (WHERE ${IS_CONSIGNMENT} AND ${IS_RECEIVED}), 0) AS received_mt,
          COUNT(*) FILTER (WHERE ${IS_CONSIGNMENT} AND ${IS_RECEIVED}
            AND ${RECEIVE_PLANNED_DATE} IS NOT NULL AND NOT ${PLANNED_DATE_SUSPECT}) AS timed,
          COUNT(*) FILTER (WHERE ${IS_CONSIGNMENT} AND ${IS_RECEIVED}
            AND ${RECEIVE_PLANNED_DATE} IS NOT NULL AND NOT ${PLANNED_DATE_SUSPECT}
            AND ${istDate("m.material_received_actual_date")} <= ${RECEIVE_PLANNED_DATE}) AS on_time,
          COUNT(*) FILTER (WHERE ${IS_CONSIGNMENT} AND m.quality_information->>'status' IN ('Okay', 'Not Okay')) AS inspected,
          COUNT(*) FILTER (WHERE ${IS_CONSIGNMENT} AND m.quality_information->>'status' = 'Not Okay') AS rejected,
          COUNT(*) FILTER (WHERE m.status = 'Replacement') AS replacements,
          COALESCE(SUM(${TALLY_AMOUNT}) FILTER (WHERE ${IS_CONSIGNMENT}), 0) AS tally_amount
        FROM material_received_information m
        JOIN purchases p ON p.id = m.purchase_id
        GROUP BY p.vendor_id
      )
      SELECT
        v.id AS vendor_id, v.vendor_name,
        po.pos, po.open_pos, po.ordered_mt,
        COALESCE(c.consignments, 0) AS consignments,
        COALESCE(c.received_mt, 0) AS received_mt,
        COALESCE(c.timed, 0) AS timed,
        COALESCE(c.on_time, 0) AS on_time,
        CASE WHEN COALESCE(c.timed, 0) > 0 THEN ROUND(100.0 * c.on_time / c.timed, 1) END AS on_time_pct,
        COALESCE(c.inspected, 0) AS inspected,
        COALESCE(c.rejected, 0) AS rejected,
        CASE WHEN COALESCE(c.inspected, 0) > 0 THEN ROUND(100.0 * c.rejected / c.inspected, 1) END AS reject_pct,
        COALESCE(c.replacements, 0) AS replacements,
        COALESCE(c.tally_amount, 0) AS tally_amount
      FROM po
      JOIN vendors_data v ON v.id = po.vendor_id
      LEFT JOIN c ON c.vendor_id = po.vendor_id
      ${filters.where}`;

    return runPagedQuery(selectSql, filters, paging, "ORDER BY pos DESC, vendor_name ASC");
  }

  /**
   * Every uploaded document of a PO (purchase_id: the PO PDF and all its receipts) or of one
   * receipt (receipt_id: that receipt and its PO's PDF), grouped by receipt and workflow stage.
   */
  async getDocuments({ purchase_id: purchaseIdRaw, receipt_id: receiptIdRaw }) {
    const purchaseIdIn = Number.parseInt(purchaseIdRaw, 10);
    const receiptId = Number.parseInt(receiptIdRaw, 10);
    if (!(receiptId > 0) && !(purchaseIdIn > 0)) {
      throw new BadRequestError("purchase_id or receipt_id is required");
    }

    const receiptSql = `
      SELECT m.id, m.purchase_id, m.status, m.invoice_no, m.created_at,
             m.geo_tagged_images, m.documents, m.replacement_material_information,
             m.quality_information, m.purchase_details_tally,
             NULLIF(m.quality_information->>'parent_mrid', '') AS parent_mrid,
             (SELECT parent.id FROM public.material_received_information parent
              WHERE parent.purchase_id = m.purchase_id
                AND parent.quality_information->>'child_mrid' = m.id::text
              LIMIT 1) AS parent_by_child
      FROM public.material_received_information m`;

    let purchaseId = purchaseIdIn;
    let receiptRows;
    if (receiptId > 0) {
      const { rows } = await pool.query(`${receiptSql} WHERE m.id = $1`, [receiptId]);
      if (!rows.length) throw new NotFoundError(`Receipt #${receiptId} not found`);
      receiptRows = rows;
      purchaseId = Number(rows[0].purchase_id);
    } else {
      const { rows } = await pool.query(`${receiptSql} WHERE m.purchase_id = $1 ORDER BY m.id`, [purchaseId]);
      receiptRows = rows;
    }

    const { rows: poRows } = await pool.query(
      `SELECT p.id, p.material, p.accounts_info, v.vendor_name,
              p.accounts_info->'po_information_from_tally'->>'orderno' AS po_order_no
       FROM public.purchases p
       LEFT JOIN public.vendors_data v ON v.id = p.vendor_id
       WHERE p.id = $1`,
      [purchaseId]
    );
    const po = poRows[0];
    if (!po) throw new NotFoundError(`Purchase order #${purchaseId} not found`);

    const poStages = collectPoDocuments(po);
    const receipts = receiptRows.map((row) => {
      const isReplacement = row.status === "Replacement";
      const parentId = row.parent_mrid || row.parent_by_child;
      const stages = collectReceiptDocuments(row);
      return {
        id: Number(row.id),
        status: row.status,
        invoice_no: row.invoice_no,
        created_at: row.created_at,
        is_replacement: isReplacement,
        parent_id: parentId ? Number(parentId) : null,
        stages,
        document_count: countDocuments(stages),
      };
    });

    return {
      purchase: {
        id: Number(po.id),
        vendor_name: po.vendor_name,
        material: po.material,
        po_order_no: po.po_order_no,
        stages: poStages,
        document_count: countDocuments(poStages),
      },
      receipts,
      scope: receiptId > 0 ? "receipt" : "purchase",
      total_documents:
        countDocuments(poStages) + receipts.reduce((sum, r) => sum + r.document_count, 0),
    };
  }
}

export default new PurchaseAdminService();
