import pool from "../config/database.js";
import { HTTP_STATUS, PURCHASE_ORDER_STAGES } from "../utils/constants.js";
import {
  addWorkingHours,
  sendNotificationToAccountsTeam,
  sendNotificationToPurchaseExecutive,
  sendNotificationToPurchaseProcessCoordinator,
} from "../utils/helpers/helper-functions.js";
import uploadFileToS3 from "../utils/helpers/uploadSOToS3.js";
import { BadRequestError, NotFoundError } from "../errors/customErrors.js";
import { toPlannedDueAt, toReceivedAt } from "../utils/helpers/purchaseDates.js";
import { cnDnSql } from "../utils/helpers/purchaseCnDn.js";
import { createNotification } from "./notification.service.js";
import { emitToUser } from "../utils/socket.js";
import errorLogsService from "./errorLogs.service.js";
import {
  REPLACEMENT_OVERDUE,
  REPLACEMENT_STATE,
  TODAY_IST,
  assertInvoiceUniqueForVendorFY,
  dateRangeCondition,
  istDate,
  toSummary,
} from "../utils/helpers/purchaseFilters.js";

// ---------- SQL pieces for the dashboard card totals ----------

// Quality check TAT: material received + 2 working hours (same as the frontend purchaseTats.js)
const QUALITY_CHECK_WORKING_HOURS = 2;

// Numeric value from a jsonb text field, NULL when it is not a number
const jsonNumber = (expr) =>
  `(CASE WHEN (${expr}) ~ '^\\s*-?[0-9]+(\\.[0-9]+)?\\s*$' THEN (${expr})::numeric END)`;

// Per PO: dispatched and received quantities of its consignments (replacement rows left out)
const PO_DISPATCH_AGGREGATES = `LEFT JOIN LATERAL (
  SELECT
    COALESCE(SUM(m.dispatched_quantity) FILTER (WHERE m.status IS DISTINCT FROM 'Replacement'), 0)
      AS dispatched_mt,
    COALESCE(SUM(m.material_received_qty_mt) FILTER (
      WHERE m.status IS DISTINCT FROM 'Replacement' AND m.material_received_actual_date IS NOT NULL
    ), 0) AS received_mt,
    COALESCE(SUM(m.dispatched_quantity) FILTER (WHERE m.status = 'Dispatched'), 0) AS in_transit_mt,
    COALESCE(ARRAY_AGG(m.id ORDER BY m.id) FILTER (WHERE m.status = 'Dispatched'), '{}') AS in_transit_ids
  FROM public.material_received_information m
  WHERE m.purchase_id = p.id
) agg ON true`;

const ORDER_COMPLETE = PURCHASE_ORDER_STAGES.complete_order_receive_stage;

// ---------- Purchase Summary payment totals ----------
// Same rules as computeReceiptMetrics in the frontend's PurchaseSummary.jsx: change both together.

// Payment is due this many calendar days after the MR date
const PAYMENT_TAT_DAYS = 4;

// Invoice value: only Tally's purchase voucher amount; NULL until Tally sends it
const PAYMENT_TALLY_AMOUNT = jsonNumber("mr.purchase_details_tally->'receiving_details'->>'amount'");

// Tally CN/DN note: under cn_dn_details when that is an object, else at the top level
const PAYMENT_TALLY_NOTE = `(CASE
  WHEN jsonb_typeof(mr.purchase_details_tally->'cn_dn_details') = 'object'
    THEN mr.purchase_details_tally->'cn_dn_details'->'cn_dn_details_from_tally'
  ELSE mr.purchase_details_tally->'cn_dn_details_from_tally'
END)`;
const PAYMENT_NOTE_TYPE = `BTRIM(COALESCE(${PAYMENT_TALLY_NOTE}->>'document_type', ''))`;
const PAYMENT_NOTE_IS_CREDIT = `(${PAYMENT_NOTE_TYPE} ~* 'credit' OR ${PAYMENT_NOTE_TYPE} ~* '^cn\\y' OR ${PAYMENT_NOTE_TYPE} ~* '^c/n\\y')`;
const PAYMENT_NOTE_AMOUNT = `COALESCE(${jsonNumber(`${PAYMENT_TALLY_NOTE}->>'credit_debit_note_amount'`)}, 0)`;

// Payments made: entries are numbers, numeric strings or { amount } / { value } objects
const PAYMENT_TOTAL_PAID = `COALESCE((
  SELECT SUM(COALESCE(CASE jsonb_typeof(e)
    WHEN 'number' THEN (e #>> '{}')::numeric
    WHEN 'string' THEN ${jsonNumber("e #>> '{}'")}
    WHEN 'object' THEN ${jsonNumber("COALESCE(e->>'amount', e->>'value')")}
  END, 0))
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(mr.payment_history) = 'array' THEN mr.payment_history ELSE '[]'::jsonb END
  ) e
), 0)`;

// Balance = invoice value + CN - DN - TDS - payments; this is everything after the invoice value
const PAYMENT_BALANCE_ADJUSTMENTS = `(
  COALESCE(mr.cn, 0) + (CASE WHEN ${PAYMENT_NOTE_IS_CREDIT} THEN ${PAYMENT_NOTE_AMOUNT} ELSE 0 END)
  - COALESCE(mr.dn, 0)
  - (CASE WHEN ${PAYMENT_NOTE_TYPE} <> '' AND NOT ${PAYMENT_NOTE_IS_CREDIT} THEN ${PAYMENT_NOTE_AMOUNT} ELSE 0 END)
  - COALESCE(mr.tds, 0)
  - ${PAYMENT_TOTAL_PAID}
)`;

// ---------- Purchase Summary: collected / uncollected ----------
// Balance of a receipt; NULL until Tally sends the invoice amount
const PAYMENT_BALANCE = `(${PAYMENT_TALLY_AMOUNT} + ${PAYMENT_BALANCE_ADJUSTMENTS})`;
// Balance is known and nothing is left to pay (overpaid counts too)
const BALANCE_CLEARED = `COALESCE(ROUND(${PAYMENT_BALANCE}, 2) <= 0, false)`;
// Marked collected by hand (an automatic stamp has auto = true)
const MANUALLY_COLLECTED = `(mr.collection_info IS NOT NULL AND mr.collection_info->>'auto' IS DISTINCT FROM 'true')`;
// Collected = marked by hand, or the balance is cleared. Decided from the data, so a balance
// that reaches 0 by any route (payment, TDS, CN/DN or invoice amount from Tally) counts
const IS_COLLECTED = `(${MANUALLY_COLLECTED} OR ${BALANCE_CLEARED})`;

// Planned receive date of a consignment: the date on the PO, else the row's planned date (IST)
const RECEIVE_PLANNED_DATE = `COALESCE(p.material_receive_date, ${istDate("m.material_received_planned_date")})`;

class PurchaseService {
  // Fetch vendors list (id and vendor_name)
  getVendorsData = async () => {
    try {
      const query = `
        SELECT id, vendor_name 
        FROM public.vendors_data 
        ORDER BY vendor_name ASC
      `;
      const { rows } = await pool.query(query);
      return rows;
    } catch (err) {
      console.error("Error in getting vendors data:", err.message);
      throw err;
    }
  };

  // Insert new purchase record into public.purchases
  createPurchase = async (purchaseData) => {
    const {
      purchase_type,
      vendor_id,
      material,
      purity,
      quantity,
      rate,
      material_receive_date,
      payment_terms,
      purchased_by,
      remarks,
    } = purchaseData;

    try {
      const query = `
      WITH inserted_purchase AS (
        INSERT INTO public.purchases (
          purchase_type,
          vendor_id,
          material,
          purity,
          quantity,
          rate,
          material_receive_date,
          payment_terms,
          purchased_by,
          remarks,
          accounts_info
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
          jsonb_build_object(
            'sent_for_po_at',
            TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          )
        )
        RETURNING *
      )
      SELECT 
        ip.*,
        vd.vendor_name
      FROM inserted_purchase ip
      LEFT JOIN public.vendors_data vd 
        ON vd.id = ip.vendor_id;
      `;

      const values = [
        purchase_type,
        vendor_id,
        material,
        purity,
        quantity,
        rate,
        material_receive_date,
        payment_terms,
        purchased_by,
        remarks,
      ];

      const { rows } = await pool.query(query, values);
      sendNotificationToAccountsTeam(
        rows[0].id,
        `A new purchase order request (#${rows[0].id}) has been created for vendor: ${rows[0].vendor_name || "N/A"}. Material: ${material}. Please review the details and proceed with PO creation.`,
        "new_purchase_record"
      );
      return rows[0];
    } catch (err) {
      console.error("Error in creating purchase record:", err.message);
      throw err;
    }
  };

  // Fetch all purchase records with vendor name joined
  // getPurchases = async () => {
  //   try {
  //     const query = `
  //       SELECT
  //         p.id,
  //         p.purchase_type,
  //         p.vendor_id,
  //         v.vendor_name,
  //         p.material,
  //         p.purity,
  //         p.quantity,
  //         p.rate,
  //         ROUND((p.quantity * p.rate)::numeric, 2) AS total_amount,
  //         p.material_receive_date,
  //         p.payment_terms,
  //         p.purchased_by,
  //         p.remarks,
  //         p.created_at,
  //         p.updated_at
  //       FROM public.purchases p
  //       LEFT JOIN public.vendors_data v ON p.vendor_id = v.id
  //       ORDER BY p.created_at DESC
  //     `;
  //     const { rows } = await pool.query(query);
  //     return rows;
  //   } catch (err) {
  //     console.error("Error in fetching purchases list:", err.message);
  //     throw err;
  //   }
  // };
  // Purchase Executive's PO list. Without `page` it returns every PO (old callers); with it,
  // one page plus the card totals, all filtered by search / type / created-date range.
  getPurchases = async ({ page = null, pageSize = 10, search = "", type = "", from = null, to = null } = {}) => {
    try {
      const values = [];
      let where = "WHERE TRUE";
      const term = typeof search === "string" ? search.trim() : "";
      if (term) {
        values.push(`%${term}%`);
        const ref = `$${values.length}`;
        where += ` AND (
          v.vendor_name ILIKE ${ref}
          OR p.material ILIKE ${ref}
          OR p.purchased_by ILIKE ${ref}
          OR p.remarks ILIKE ${ref}
          OR p.id::text ILIKE ${ref}
          OR p.accounts_info->'po_information_from_tally'->>'orderno' ILIKE ${ref}
        )`;
      }
      const purchaseType = typeof type === "string" ? type.trim() : "";
      if (purchaseType && purchaseType.toLowerCase() !== "all") {
        values.push(`%${purchaseType}%`);
        where += ` AND p.purchase_type ILIKE $${values.length}`;
      }
      where += dateRangeCondition("p.created_at", { from, to }, values);

      const paged = page !== null && page !== undefined;
      const dataValues = [...values];
      let limitSql = "";
      if (paged) {
        dataValues.push(pageSize, (page - 1) * pageSize);
        limitSql = `LIMIT $${dataValues.length - 1} OFFSET $${dataValues.length}`;
      }

      const query = `
        SELECT 
          p.id,
          p.purchase_type,
          p.vendor_id,
          v.vendor_name,
          p.material,
          p.purity,
          p.quantity,
          p.rate,
          ROUND((p.quantity * p.rate)::numeric, 2) AS total_amount,
          to_char(p.material_receive_date, 'YYYY-MM-DD') AS material_receive_date,
          p.payment_terms,
          p.purchased_by,
          p.remarks,
          p.accounts_info,
          p.accounts_info->'po_information_from_tally'->>'orderno' AS po_order_no,
          p.accounts_info->'po_information_from_tally'->>'pdf_url' AS po_pdf_url,
          p.created_at,
          p.updated_at,

          COALESCE(
            (
              SELECT json_agg(
                json_build_object(
                  'receiving_id', m.id,
                  'purchase_id', m.purchase_id,
                  'receiving_status', m.status,
                  'received_quantity_mt', m.material_received_qty_mt,
                  'received_date', m.material_received_actual_date,
                  'quality_information', m.quality_information
                )
                ORDER BY m.created_at DESC
              )
              FROM public.material_received_information m
              WHERE m.purchase_id = p.id
                AND m.quality_information->>'status' = 'Not Okay'
                AND m.quality_information->'not_okay_details'->>'replacement_raised' = 'true'
            ),
            '[]'::json
          ) AS replacement_entries

        FROM public.purchases p
        LEFT JOIN public.vendors_data v ON p.vendor_id = v.id
        ${where}
        ORDER BY p.created_at DESC, p.id DESC
        ${limitSql}
      `;
      const { rows } = await pool.query(query, dataValues);
      if (!paged) return rows;

      const summaryResult = await pool.query(
        `
        SELECT
          COUNT(*) AS total_pos,
          COALESCE(SUM(p.quantity), 0) AS ordered_mt,
          COALESCE(SUM(p.quantity * p.rate), 0) AS order_value,
          COALESCE(SUM(agg.received_mt), 0) AS received_mt,
          COALESCE(SUM(GREATEST(p.quantity - agg.received_mt, 0))
            FILTER (WHERE p.order_status IS DISTINCT FROM 'Order Complete'), 0) AS pending_mt,
          COUNT(*) FILTER (
            WHERE NULLIF(p.accounts_info->>'po_completed_at', '') IS NULL
              AND p.order_status IS DISTINCT FROM 'Order Complete'
          ) AS awaiting_tally_po,
          COUNT(*) FILTER (WHERE p.order_status = 'Order Complete') AS completed,
          COUNT(*) FILTER (WHERE p.purchase_type ILIKE '%misc%') AS misc,
          COUNT(*) FILTER (WHERE p.purchase_type IS NULL OR p.purchase_type NOT ILIKE '%misc%') AS regular
        FROM public.purchases p
        LEFT JOIN public.vendors_data v ON p.vendor_id = v.id
        ${PO_DISPATCH_AGGREGATES}
        ${where}
      `,
        values
      );
      const summary = toSummary(summaryResult.rows[0]);
      summary.avg_rate = summary.ordered_mt > 0 ? summary.order_value / summary.ordered_mt : 0;
      return { rows, totalItems: summary.total_pos, summary };
    } catch (err) {
      console.error("Error in fetching purchases list:", err.message);
      throw err;
    }
  };

  // getPOCreationRequests = async () => {
  //   try {
  //     const query = `SELECT *
  //     FROM public.purchases p left join vendors_data v on p.vendor_id = v.id
  //     WHERE accounts_info ? 'sent_for_po_at'
  //       AND accounts_info->>'sent_for_po_at' IS NOT NULL;`;
  //     const { rows } = await pool.query(query);
  //     return rows;
  //   } catch (err) {
  //     console.error("Error in fetching PO creation requests:", err.message);
  //     throw err;
  //   }
  // };

  getPOCreationRequests = async () => {
    try {
      const query = `
      SELECT
          p.*,
          v.vendor_name,
          p.accounts_info->>'sent_for_po_at' AS po_requested_at
      FROM public.purchases p
      LEFT JOIN vendors_data v ON p.vendor_id = v.id
      WHERE p.accounts_info ? 'sent_for_po_at'
          AND p.accounts_info->>'sent_for_po_at' IS NOT NULL
          AND NOT (p.accounts_info ? 'po_completed_at')
      ORDER BY p.created_at DESC;
    `;

      const { rows } = await pool.query(query);
      return rows;
    } catch (err) {
      console.error("Error in fetching PO creation requests:", err.message);
      throw err;
    }
  };

  completePOCreationFromTally = async (data, poPdfFile = null) => {
    const client = await pool.connect();
    let processingStage = "connecting_to_database";
    let pdfUrl = null;
    let crn = data?.crn ?? null;
    const pdfFileMetadata = poPdfFile
      ? {
          originalname: poPdfFile.originalname,
          mimetype: poPdfFile.mimetype,
          size: poPdfFile.size,
        }
      : null;

    try {
      const { crn: purchaseId, ...poData } = data;
      crn = purchaseId;

      if (!crn) {
        const error = new Error("CRN is required");
        error.statusCode = HTTP_STATUS.BAD_REQUEST;
        throw error;
      }

      processingStage = "starting_database_transaction";
      await client.query("BEGIN");

      processingStage = "finding_purchase_order";
      const crnData = await client.query(
        `SELECT id, accounts_info
       FROM public.purchases
       WHERE id = $1
       FOR UPDATE`,
        [crn]
      );

      if (crnData.rows.length === 0) {
        const error = new Error(`No purchase record found for CRN: ${crn}`);
        error.statusCode = HTTP_STATUS.NOT_FOUND;
        throw error;
      }

      const existingAccountsInfo = crnData.rows[0].accounts_info || {};
      const existingPO = existingAccountsInfo.po_information_from_tally;

      // Normalize objects for comparison (ignores guid & previously saved S3 URL)
      const normalize = (obj, ignoreVolatileKeys = false) => {
        if (Array.isArray(obj)) {
          return obj.map((item) => normalize(item));
        }

        if (obj !== null && typeof obj === "object") {
          return Object.keys(obj)
            .filter((key) => !(ignoreVolatileKeys && (key === "guid" || key === "pdf_url")))
            .sort()
            .reduce((result, key) => {
              result[key] = normalize(obj[key]);
              return result;
            }, {});
        }

        return obj;
      };

      const companyName = process.env.COMPANY_NAME || "default-company";
      const s3FolderPath = `${companyName}/purchase-orders/${crn}/accounts/po-document`;

      // Case 1: New PO creation
      if (!existingPO) {
        if (poPdfFile) {
          processingStage = "uploading_po_pdf_to_s3";
          pdfUrl = await uploadFileToS3(poPdfFile, s3FolderPath);
          console.log("Purchase PO PDF uploaded to S3:", pdfUrl);
          if (typeof pdfUrl !== "string" || !pdfUrl.trim()) {
            throw new Error("Purchase PO PDF upload did not return an S3 URL.");
          }
        }

        const finalPoData = {
          ...poData,
          ...(pdfUrl && { pdf_url: pdfUrl }),
        };

        const query = `
        UPDATE public.purchases
        SET
          accounts_info = jsonb_set(
            jsonb_set(
              COALESCE(accounts_info, '{}'::jsonb),
              '{po_information_from_tally}',
              $2::jsonb,
              true
            ),
            '{po_completed_at}',
            to_jsonb(NOW() AT TIME ZONE 'UTC'),
            true
          ),
          updated_at = NOW()
        WHERE id = $1
        RETURNING *;
      `;

        processingStage = "saving_po_details_to_database";
        const result = await client.query(query, [crn, JSON.stringify(finalPoData)]);

        processingStage = "committing_database_transaction";
        await client.query("COMMIT");

        processingStage = "sending_po_completion_notifications";
        const vendorResult = await client.query(
          `SELECT vendor_name
            FROM public.vendors_data
            WHERE id = $1`,
          [result.rows[0].vendor_id]
        );

        const vendorName = vendorResult.rows[0]?.vendor_name || "Unknown Vendor";

        // await sendNotificationToPurchaseExecutive(
        //   crn,
        //   `PO Completed | #${crn} | ${vendorName}`,
        //   "po_generation_completed"
        // );

        const quantity = result.rows[0].quantity;
        const quantityText =
          quantity == null ? "N/A" : `${Number(quantity).toLocaleString("en-IN")} MT`;

        const notificationMessage = `PO Completed | #${crn} | ${vendorName} | ${quantityText}`;

        await Promise.all([
          sendNotificationToPurchaseExecutive(crn, notificationMessage, "po_generation_completed"),
          sendNotificationToPurchaseProcessCoordinator(
            notificationMessage,
            "po_generation_completed"
          ),
        ]);

        return {
          statusCode: HTTP_STATUS.CREATED,
          message: "PO created successfully",
          data: result.rows[0],
        };
      }

      // Compare PO data, while allowing a replacement PDF to be saved independently.
      const existingData = JSON.stringify(normalize(existingPO, true));
      const incomingData = JSON.stringify(normalize(poData, true));

      // A replacement PDF must be saved even when the Tally PO fields are unchanged.
      if (existingData === incomingData && !poPdfFile) {
        processingStage = "committing_database_transaction";
        await client.query("COMMIT");

        return {
          statusCode: HTTP_STATUS.OK,
          message: "Nothing to Update",
          data: crnData.rows[0],
        };
      }

      // Update PO data and replace the PDF when one is attached.
      pdfUrl = existingPO.pdf_url || null;
      if (poPdfFile) {
        processingStage = "uploading_po_pdf_to_s3";
        pdfUrl = await uploadFileToS3(poPdfFile, s3FolderPath);
        console.log("Purchase PO PDF uploaded to S3:", pdfUrl);
        if (typeof pdfUrl !== "string" || !pdfUrl.trim()) {
          throw new Error("Purchase PO PDF upload did not return an S3 URL.");
        }
      }

      const finalPoData = {
        ...poData,
        ...(pdfUrl && { pdf_url: pdfUrl }),
      };

      const updateQuery = `
      UPDATE public.purchases
      SET
        accounts_info = jsonb_set(
          jsonb_set(
            COALESCE(accounts_info, '{}'::jsonb),
            '{po_information_from_tally}',
            $2::jsonb,
            true
          ),
          '{po_completed_at}',
          to_jsonb(NOW() AT TIME ZONE 'UTC'),
          true
        ),
        updated_at = NOW()
      WHERE id = $1
      RETURNING *;
    `;

      processingStage = "saving_po_details_to_database";
      const updateResult = await client.query(updateQuery, [crn, JSON.stringify(finalPoData)]);

      processingStage = "committing_database_transaction";
      await client.query("COMMIT");

      return {
        statusCode: HTTP_STATUS.OK,
        message: "PO information updated successfully",
        data: updateResult.rows[0],
      };
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Failed to roll back purchase PO Tally transaction:", rollbackError);
      }

      console.error("Error in completing PO creation from Tally:", err);
      try {
        await errorLogsService.createErrorLog(
          "purchase-po-from-tally",
          err.message || "Failed to save Tally purchase PO details.",
          {
            processingStage,
            crn,
            tallyDetails: data || {},
            pdfFileReceived: Boolean(poPdfFile),
            pdfFile: pdfFileMetadata,
            pdfUrl,
            error: {
              name: err.name,
              message: err.message,
              code: err.code,
              stack: err.stack,
            },
          }
        );
      } catch (logError) {
        console.error("Failed to save Tally purchase PO error details:", logError);
      }
      throw err;
    } finally {
      client.release();
    }
  };

  receiveMaterialReceiptsFromTally = async (voucher) => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const crn = String(voucher?.CRN ?? "").trim();
      const invoiceNo = String(voucher?.supplierInvoiceNo ?? "").trim();
      const purchaseId = Number(crn);

      if (!Number.isSafeInteger(purchaseId) || purchaseId <= 0 || !invoiceNo) {
        throw new BadRequestError(
          "The purchase voucher must include a valid CRN and supplierInvoiceNo."
        );
      }

      const availableRowResult = await client.query(
        `SELECT id
         FROM public.material_received_information
         WHERE purchase_id = $1
           AND invoice_no = $2
           AND (
             purchase_details_tally IS NULL
             OR purchase_details_tally = 'null'::jsonb
           )
         ORDER BY id ASC
         LIMIT 1
         FOR UPDATE`,
        [purchaseId, invoiceNo]
      );

      if (availableRowResult.rows.length === 0) {
        const matchingRowResult = await client.query(
          `SELECT EXISTS (
             SELECT 1
             FROM public.material_received_information
             WHERE purchase_id = $1 AND invoice_no = $2
           ) AS has_match`,
          [purchaseId, invoiceNo]
        );

        if (!matchingRowResult.rows[0].has_match) {
          throw new BadRequestError(
            `This purchase receiving does not exist in DB (CRN: ${crn}, invoice: ${invoiceNo}).`
          );
        }

        throw new BadRequestError(
          `Data already exists in DB for this purchase receiving (CRN: ${crn}, invoice: ${invoiceNo}).`
        );
      }

      const availableRow = availableRowResult.rows[0];
      const updateResult = await client.query(
        `UPDATE public.material_received_information
         SET purchase_details_tally = $1::jsonb
         WHERE id = $2
           AND (
             purchase_details_tally IS NULL
             OR purchase_details_tally = 'null'::jsonb
           )
         RETURNING id`,
        [JSON.stringify({ receiving_details: voucher }), availableRow.id]
      );

      if (updateResult.rows.length === 0) {
        throw new BadRequestError(
          `Data already exists in DB for this purchase receiving (CRN: ${crn}, invoice: ${invoiceNo}).`
        );
      }

      await client.query("COMMIT");
      return {
        id: updateResult.rows[0].id,
        purchase_id: purchaseId,
        invoice_no: invoiceNo,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  };

  receivePurchaseCreditDebitNoteFromTally = async ({
    documentType,
    creditDebitNoteNumber,
    creditDebitNoteAmount,
    creditDebitNoteQuantity,
    originalInvoiceNumber,
    buyerName,
    pdfFile,
  }) => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const matchingReceipt = await client.query(
        `SELECT mr.id, mr.purchase_id
         FROM public.material_received_information mr
         JOIN public.purchases p ON p.id = mr.purchase_id
         JOIN public.vendors_data vd ON vd.id = p.vendor_id
         WHERE LOWER(BTRIM(vd.vendor_name)) = LOWER(BTRIM($1))
           AND (
             BTRIM(COALESCE(mr.invoice_no::text, '')) = BTRIM($2)
             OR BTRIM(COALESCE(
               mr.purchase_details_tally->'receiving_details'->>'supplierInvoiceNo',
               ''
             )) = BTRIM($2)
           )
         ORDER BY mr.id DESC
         LIMIT 1
         FOR UPDATE OF mr`,
        [buyerName, originalInvoiceNumber]
      );

      if (matchingReceipt.rows.length === 0) {
        throw new BadRequestError(
          `This purchase receiving does not exist in DB for vendor "${buyerName}" and invoice "${originalInvoiceNumber}".`
        );
      }

      const duplicateNote = await client.query(
        `SELECT EXISTS (
           SELECT 1
           FROM public.material_received_information mr
           JOIN public.purchases p ON p.id = mr.purchase_id
           JOIN public.vendors_data vd ON vd.id = p.vendor_id
           WHERE LOWER(BTRIM(vd.vendor_name)) = LOWER(BTRIM($1))
             AND (
               BTRIM(COALESCE(mr.invoice_no::text, '')) = BTRIM($2)
               OR BTRIM(COALESCE(
                 mr.purchase_details_tally->'receiving_details'->>'supplierInvoiceNo',
                 ''
               )) = BTRIM($2)
             )
             AND COALESCE(
               mr.purchase_details_tally
                 ->'cn_dn_details'
                 ->'cn_dn_details_from_tally'
                 ->>'credit_debit_note_number',
               mr.purchase_details_tally
                 ->'cn_dn_details_from_tally'
                 ->>'credit_debit_note_number'
             ) = $3
         ) AS note_exists`,
        [buyerName, originalInvoiceNumber, creditDebitNoteNumber]
      );

      if (duplicateNote.rows[0].note_exists) {
        throw new BadRequestError("Data already exists in DB for this credit/debit note.");
      }

      const { id: mrId, purchase_id: crn } = matchingReceipt.rows[0];
      const companyName = process.env.COMPANY_NAME || "default-company";
      const noteType = String(documentType || "").trim();
      const isCreditNote =
        /credit/i.test(noteType) || /^cn\b/i.test(noteType) || /^c\/n\b/i.test(noteType);
      const noteFolder = isCreditNote ? "CN_document" : "DN_document";
      const s3Path = `${companyName}/purchase-orders/${crn}/${mrId}/${noteFolder}`;
      const pdfUrl = await uploadFileToS3(pdfFile, s3Path);
      console.log("Purchase CN/DN PDF uploaded to S3:", pdfUrl);

      const details = {
        document_type: documentType,
        credit_debit_note_number: creditDebitNoteNumber,
        credit_debit_note_amount: creditDebitNoteAmount,
        credit_debit_note_quantity: creditDebitNoteQuantity,
        original_invoice_number: originalInvoiceNumber,
        buyer_name: buyerName,
      };
      const issuedAt = new Date().toISOString();

      const updateResult = await client.query(
        `UPDATE public.material_received_information
         SET purchase_details_tally =
           (
             (CASE
               WHEN jsonb_typeof(purchase_details_tally) = 'object'
                 THEN purchase_details_tally
               ELSE '{}'::jsonb
             END)
             - 'cn_dn_details_from_tally'
             - 'cn_dn_document_url'
             - 'cn_or_dn_issue_status'
             - 'cn_or_dn_issue_timestamp'
           ) || jsonb_build_object(
             'cn_dn_details', jsonb_build_object(
               'cn_dn_details_from_tally', $1::jsonb,
               'cn_dn_document_url', $2::text,
               'cn_or_dn_issue_status', TRUE,
               'cn_or_dn_issue_timestamp', $3::text
             )
           )
         WHERE id = $4
         RETURNING id, purchase_id, invoice_no`,
        [JSON.stringify(details), pdfUrl, issuedAt, mrId]
      );

      await client.query("COMMIT");
      return updateResult.rows[0];
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("Error saving purchase CN/DN details from Tally:", err.message);
      throw err;
    } finally {
      client.release();
    }
  };

  getCompletePOCreationFromTallyData = async ({ page = 1, pageSize = 10, search = "" }) => {
    try {
      const offset = (page - 1) * pageSize;
      const queryParams = [];
      let paramIndex = 1;

      // Base conditions
      let whereClause = `
      WHERE p.accounts_info ? 'po_completed_at'
        AND NULLIF(p.accounts_info->>'po_completed_at', '') IS NOT NULL
    `;

      // Optional Search filter
      if (search) {
        whereClause += `
        AND (
          v.vendor_name ILIKE $${paramIndex}
          OR p.material ILIKE $${paramIndex}
          OR p.purchased_by ILIKE $${paramIndex}
          OR p.id::text ILIKE $${paramIndex}
          OR p.accounts_info->'po_information_from_tally'->>'orderno' ILIKE $${paramIndex}
        )
      `;
        queryParams.push(`%${search}%`);
        paramIndex++;
      }

      // 1. Get Total Count for Pagination
      const countQuery = `
      SELECT COUNT(*) AS total
      FROM public.purchases p
      LEFT JOIN public.vendors_data v ON p.vendor_id = v.id
      ${whereClause};
    `;

      const countResult = await pool.query(countQuery, queryParams);
      const totalItems = parseInt(countResult.rows[0]?.total || 0, 10);

      // 2. Get Paginated Data (p.* placed last so p.id, p.created_at, p.updated_at are NOT overwritten by v)
      const dataQuery = `
      SELECT
        v.vendor_name,
        p.*,
        (p.accounts_info->>'po_completed_at')::timestamp AT TIME ZONE 'UTC' AS po_completed_at_utc
      FROM public.purchases p
      LEFT JOIN public.vendors_data v ON p.vendor_id = v.id
      ${whereClause}
      ORDER BY
        COALESCE(
          (p.accounts_info->>'po_completed_at')::timestamp AT TIME ZONE 'UTC',
          p.created_at
        ) DESC,
        p.id DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1};
    `;

      queryParams.push(pageSize, offset);

      const { rows } = await pool.query(dataQuery, queryParams);

      return { rows, totalItems };
    } catch (err) {
      console.error("Error in fetching completed PO creation from Tally:", err.message);
      throw err;
    }
  };

  getDEOAssignedWorkData = async ({ page = 1, pageSize = 10, search = "", from = null, to = null }) => {
    try {
      const offset = (page - 1) * pageSize;

      const values = [];
      let searchCondition = "";

      if (search) {
        values.push(`%${search}%`);

        searchCondition = `
        AND (
          p.material ILIKE $1
          OR p.purity ILIKE $1
          OR p.purchase_type ILIKE $1
          OR p.purchased_by ILIKE $1
          OR p.remarks ILIKE $1
          OR vd.vendor_name ILIKE $1
          OR p.accounts_info->'po_information_from_tally'->>'orderno' ILIKE $1
          OR p.accounts_info->'po_information_from_tally'->>'partyname' ILIKE $1
          OR p.accounts_info->'po_information_from_tally'->>'itemname' ILIKE $1
        )
      `;
      }

      // Date range (IST days) on p.created_at
      const dateCondition = dateRangeCondition(
        "p.created_at",
        { from, to },
        values
      );

      const baseCondition = `
      WHERE
        p.accounts_info->>'sent_for_po_at' IS NOT NULL
        AND p.accounts_info->>'sent_for_po_at' <> ''
        AND p.accounts_info->>'po_completed_at' IS not NULL
        and (
          p.order_status IS NULL
          OR p.order_status != 'Order Complete'
        )
    `;

      // Fetch total count
      const countQuery = `
      SELECT COUNT(*)::INTEGER AS total_items
      FROM public.purchases p
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
    `;

      const countResult = await pool.query(countQuery, values);

      const totalItems = countResult.rows[0].total_items;

      // Fetch paginated records
      const dataValues = [...values];

      dataValues.push(pageSize);
      const limitParam = dataValues.length;

      dataValues.push(offset);
      const offsetParam = dataValues.length;

      const dataQuery = `
      SELECT
        p.*,
        vd.vendor_name,
        COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'id', m.id,
                'purchase_id', m.purchase_id,
                'rate', m.rate,
                'status', m.status,
                'material_received_qty_mt', m.material_received_qty_mt,
                'material_recieved_qty', m.material_received_qty_mt,
                'balance', m.balance,
                'material_received_planned_date', m.material_received_planned_date,
                'material_receive_date_planned', m.material_received_planned_date,
                'material_received_actual_date', m.material_received_actual_date,
                'material_receive_date_actual', m.material_received_actual_date,
                'dispatch_info', m.geo_tagged_images->'dispatch_info',
                'replacement_material_information', m.replacement_material_information,
                'geo_tagged_images', m.geo_tagged_images,
                'quality_information', m.quality_information,
                'created_at', m.created_at,
                'dispatched_quantity', m.dispatched_quantity,
                'invoice_no', m.invoice_no,
                'documents', m.documents
              ) ORDER BY m.created_at ASC
            )
            FROM public.material_received_information m
            WHERE m.purchase_id = p.id
          ),
          '[]'::json
        ) AS material_received_entries,
        agg.received_mt,
        agg.in_transit_mt,
        agg.in_transit_ids
      FROM public.purchases p
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${PO_DISPATCH_AGGREGATES}
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
      ORDER BY
        (p.accounts_info->>'sent_for_po_at')::TIMESTAMPTZ DESC,
        p.id DESC
      LIMIT $${limitParam}
      OFFSET $${offsetParam}
    `;

      const dataResult = await pool.query(dataQuery, dataValues);

      // Card totals over the same filtered set (all pages)
      const summaryResult = await pool.query(
        `
      SELECT
        COUNT(*) AS total_pos,
        COALESCE(SUM(p.quantity), 0) AS ordered_mt,
        COALESCE(SUM(agg.dispatched_mt), 0) AS dispatched_mt,
        COALESCE(SUM(GREATEST(p.quantity - agg.dispatched_mt, 0)), 0) AS pending_dispatch_mt
      FROM public.purchases p
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${PO_DISPATCH_AGGREGATES}
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
    `,
        values
      );

      return {
        rows: dataResult.rows,
        totalItems,
        summary: toSummary(summaryResult.rows[0]),
      };
    } catch (err) {
      console.error("Error in fetching DEO assigned work data:", err.message);
      throw err;
    }
  };

  getDEOWorkHistoryData = async ({ page = 1, pageSize = 10, search = "", from = null, to = null }) => {
    try {
      const offset = (page - 1) * pageSize;

      const values = [];
      let searchCondition = "";

      if (search) {
        values.push(`%${search}%`);

        searchCondition = `
        AND (
          p.material ILIKE $1
          OR p.purity ILIKE $1
          OR p.purchase_type ILIKE $1
          OR p.purchased_by ILIKE $1
          OR p.remarks ILIKE $1
          OR vd.vendor_name ILIKE $1
          OR p.accounts_info->'po_information_from_tally'->>'orderno' ILIKE $1
          OR p.accounts_info->'po_information_from_tally'->>'partyname' ILIKE $1
          OR p.accounts_info->'po_information_from_tally'->>'itemname' ILIKE $1
        )
      `;
      }

      // Date range (IST days) on p.created_at
      const dateCondition = dateRangeCondition(
        "p.created_at",
        { from, to },
        values
      );

      const baseCondition = `
      WHERE
        p.accounts_info->>'sent_for_po_at' IS NOT NULL
        AND p.accounts_info->>'sent_for_po_at' <> ''
        AND p.order_status = 'Order Complete'
    `;

      // Fetch total count
      const countQuery = `
      SELECT COUNT(*)::INTEGER AS total_items
      FROM public.purchases p
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
    `;

      const countResult = await pool.query(countQuery, values);
      const totalItems = countResult.rows[0].total_items;

      // Fetch paginated records
      const dataValues = [...values];

      dataValues.push(pageSize);
      const limitParam = dataValues.length;

      dataValues.push(offset);
      const offsetParam = dataValues.length;

      const dataQuery = `
      SELECT
        p.*,
        vd.vendor_name,
        COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'id', m.id,
                'purchase_id', m.purchase_id,
                'rate', m.rate,
                'status', m.status,
                'material_received_qty_mt', m.material_received_qty_mt,
                'material_recieved_qty', m.material_received_qty_mt,
                'balance', m.balance,
                'material_received_planned_date', m.material_received_planned_date,
                'material_receive_date_planned', m.material_received_planned_date,
                'material_received_actual_date', m.material_received_actual_date,
                'material_receive_date_actual', m.material_received_actual_date,
                'dispatch_info', m.geo_tagged_images->'dispatch_info',
                'replacement_material_information', m.replacement_material_information,
                'geo_tagged_images', m.geo_tagged_images,
                'quality_information', m.quality_information,
                'created_at', m.created_at
              ) ORDER BY m.created_at ASC
            )
            FROM public.material_received_information m
            WHERE m.purchase_id = p.id
          ),
          '[]'::json
        ) AS material_received_entries
      FROM public.purchases p
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
      ORDER BY
        p.updated_at DESC,
        p.id DESC
      LIMIT $${limitParam}
      OFFSET $${offsetParam}
    `;

      const dataResult = await pool.query(dataQuery, dataValues);

      // Card totals over the same filtered set (all pages)
      const summaryResult = await pool.query(
        `
      SELECT
        COUNT(*) AS completed_pos,
        COALESCE(SUM(p.quantity), 0) AS ordered_mt,
        COALESCE(SUM(agg.received_mt), 0) AS received_mt
      FROM public.purchases p
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${PO_DISPATCH_AGGREGATES}
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
    `,
        values
      );

      return {
        rows: dataResult.rows,
        totalItems,
        summary: toSummary(summaryResult.rows[0]),
      };
    } catch (err) {
      console.error("Error in fetching DEO work history data:", err.message);
      throw err;
    }
  };

  getDEOQualityConfirmationData = async ({ page = 1, pageSize = 10, search = "", from = null, to = null }) => {
    try {
      const offset = (page - 1) * pageSize;

      const values = [];
      let searchCondition = "";

      if (search && search.trim() !== "") {
        values.push(`%${search.trim()}%`);

        searchCondition = `
        AND (
          m.id::TEXT ILIKE $1
          OR p.id::TEXT ILIKE $1
          OR p.material ILIKE $1
          OR p.purity ILIKE $1
          OR p.purchase_type ILIKE $1
          OR p.purchased_by ILIKE $1
          OR p.remarks ILIKE $1
          OR vd.vendor_name ILIKE $1
          OR m.status ILIKE $1
          OR m.quality_information->>'status' ILIKE $1
        )
      `;
      }

      // Date range (IST days) on (NULLIF(m.quality_information->>'status_updated_at', ''))::timestamptz
      const dateCondition = dateRangeCondition(
        "(NULLIF(m.quality_information->>'status_updated_at', ''))::timestamptz",
        { from, to },
        values
      );

      const baseCondition = `
      WHERE (
        m.quality_information IS NOT NULL 
        AND m.quality_information ? 'status' 
        AND m.quality_information->>'status' IS NOT NULL 
        AND m.quality_information->>'status' <> ''
      ) 
    `;

      // Fetch total count
      const countQuery = `
      SELECT COUNT(*)::INTEGER AS total_items
      FROM public.material_received_information m
      JOIN public.purchases p ON m.purchase_id = p.id
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
    `;

      const countResult = await pool.query(countQuery, values);
      const totalItems = countResult.rows[0].total_items;

      // Fetch paginated records
      const dataValues = [...values];

      dataValues.push(pageSize);
      const limitParam = dataValues.length;

      dataValues.push(offset);
      const offsetParam = dataValues.length;

      const dataQuery = `
      SELECT
        m.id,
        m.id AS receiving_id,
        m.purchase_id,
        m.rate AS receiving_rate,
        m.rate,
        m.status AS receiving_status,
        m.status,
        m.material_received_qty_mt,
        m.material_received_qty_mt AS material_recieved_qty,
        m.balance,
        m.material_received_planned_date,
        m.material_received_actual_date,
        m.geo_tagged_images,
        m.geo_tagged_images->'dispatch_info' AS dispatch_info,
        m.quality_information,
        m.created_at,
        -- Purchase Order Information
        p.id AS po_id,
        p.purchase_type,
        p.material,
        p.purity,
        p.quantity AS po_quantity,
        p.rate AS po_rate,
        p.purchased_by,
        p.remarks AS po_remarks,
        p.order_status,
        to_char(p.material_receive_date, 'YYYY-MM-DD') AS material_receive_date, p.created_at AS po_created_at,
        p.payment_terms,
        p.accounts_info,
        -- Vendor Information
        COALESCE(vd.vendor_name, 'N/A') AS vendor_name,
        vd.id AS vendor_id
      FROM public.material_received_information m
      JOIN public.purchases p ON m.purchase_id = p.id
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
      ORDER BY
        (m.quality_information->>'status_updated_at') DESC NULLS LAST,
        m.created_at DESC,
        m.id DESC
      LIMIT $${limitParam}
      OFFSET $${offsetParam}
    `;

      const dataResult = await pool.query(dataQuery, dataValues);

      // Card totals over the same filtered set (all pages)
      const summaryResult = await pool.query(
        `
      SELECT
        COUNT(*) AS inspected,
        COUNT(*) FILTER (WHERE m.quality_information->>'status' = 'Okay') AS okay,
        COUNT(*) FILTER (WHERE m.quality_information->>'status' = 'Not Okay') AS not_okay,
        COALESCE(SUM(${jsonNumber("m.quality_information->'not_okay_details'->>'replaced_quantity_mt'")})
          FILTER (WHERE m.quality_information->'not_okay_details'->>'replacement_raised' = 'true'), 0)
          AS replacement_mt_raised
      FROM public.material_received_information m
      JOIN public.purchases p ON m.purchase_id = p.id
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
    `,
        values
      );

      return {
        rows: dataResult.rows,
        totalItems,
        summary: toSummary(summaryResult.rows[0]),
      };
    } catch (err) {
      console.error("Error in fetching DEO quality confirmation data:", err.message);
      throw err;
    }
  };

  /**
   * Fetch DEO Pending Quality Confirmation Data
   * From public.material_received_information where quality_information -> status IS NULL or not set
   */
  getDEOPendingQualityConfirmationData = async ({ page = 1, pageSize = 10, search = "", from = null, to = null }) => {
    try {
      const offset = (page - 1) * pageSize;

      let searchCondition = "";
      const values = [];

      if (search && search.trim() !== "") {
        values.push(`%${search.trim()}%`);
        searchCondition = `
        AND (
          m.id::TEXT ILIKE $1
          OR p.id::TEXT ILIKE $1
          OR p.material ILIKE $1
          OR p.purity ILIKE $1
          OR p.purchase_type ILIKE $1
          OR p.purchased_by ILIKE $1
          OR p.remarks ILIKE $1
          OR vd.vendor_name ILIKE $1
          OR m.status ILIKE $1
        )
      `;
      }

      // Date range (IST days) on m.material_received_actual_date
      const dateCondition = dateRangeCondition(
        "m.material_received_actual_date",
        { from, to },
        values
      );

      const baseCondition = `
      WHERE (
        m.quality_information IS NULL 
        OR NOT (m.quality_information ? 'status') 
        OR m.quality_information->>'status' IS NULL 
        OR m.quality_information->>'status' = ''
      ) AND (
          m.status = 'Partial'
          OR m.status = 'Complete'
      )
    `;

      // Fetch total count
      const countQuery = `
      SELECT COUNT(*)::INTEGER AS total_items
      FROM public.material_received_information m
      JOIN public.purchases p ON m.purchase_id = p.id
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
    `;

      const countResult = await pool.query(countQuery, values);
      const totalItems = countResult.rows[0].total_items;

      // Fetch paginated records
      const dataValues = [...values];

      dataValues.push(pageSize);
      const limitParam = dataValues.length;

      dataValues.push(offset);
      const offsetParam = dataValues.length;

      const dataQuery = `
      SELECT
        m.id,
        m.id AS receiving_id,
        m.purchase_id,
        m.rate AS receiving_rate,
        m.rate,
        m.status AS receiving_status,
        m.status,
        m.material_received_qty_mt,
        m.material_received_qty_mt AS material_recieved_qty,
        m.balance,
        m.material_received_planned_date,
        m.material_received_actual_date,
        m.geo_tagged_images,
        m.geo_tagged_images->'dispatch_info' AS dispatch_info,
        m.quality_information,
        m.created_at,
        -- Purchase Order Information
        p.id AS po_id,
        p.purchase_type,
        p.material,
        p.purity,
        p.quantity AS po_quantity,
        p.rate AS po_rate,
        p.purchased_by,
        p.remarks AS po_remarks,
        p.order_status,
        to_char(p.material_receive_date, 'YYYY-MM-DD') AS material_receive_date, p.created_at AS po_created_at,
        p.payment_terms,
        p.accounts_info,
        -- Vendor Information
        COALESCE(vd.vendor_name, 'N/A') AS vendor_name,
        vd.id AS vendor_id
      FROM public.material_received_information m
      JOIN public.purchases p ON m.purchase_id = p.id
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
      ORDER BY
        m.created_at DESC,
        m.id DESC
      LIMIT $${limitParam}
      OFFSET $${offsetParam}
    `;

      const dataResult = await pool.query(dataQuery, dataValues);

      // Card totals over the same filtered set (all pages). Overdue = past the quality check
      // TAT (received + 2 working hours), counted with the same working-hours calendar.
      const summaryResult = await pool.query(
        `
      SELECT m.material_received_qty_mt, m.material_received_actual_date
      FROM public.material_received_information m
      JOIN public.purchases p ON m.purchase_id = p.id
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
    `,
        values
      );
      const nowMs = Date.now();
      summaryResult.rows = [
        summaryResult.rows.reduce(
          (acc, r) => {
            acc.pending += 1;
            acc.mt_awaiting += Number(r.material_received_qty_mt) || 0;
            const due = r.material_received_actual_date
              ? addWorkingHours(r.material_received_actual_date, QUALITY_CHECK_WORKING_HOURS)
              : null;
            if (due && due.getTime() < nowMs) acc.overdue += 1;
            return acc;
          },
          { pending: 0, mt_awaiting: 0, overdue: 0 }
        ),
      ];

      return {
        rows: dataResult.rows,
        totalItems,
        summary: toSummary(summaryResult.rows[0]),
      };
    } catch (err) {
      console.error("Error in fetching DEO pending quality confirmation data:", err.message);
      throw err;
    }
  };

  /**
   * Submit Quality Inspection for a material received record
   */
  submitQualityInspection = async ({
    receivingId,
    purchaseId,
    status,
    purity_received,
    quality_report_pdf,
    not_okay_details,
    user,
  }) => {
    const client = await pool.connect();
    try {
      let resolvedReceivingId = receivingId;

      // 1. Check parent entry existence
      const checkQuery = `
      SELECT m.*, p.order_status, p.id as po_id
      FROM public.material_received_information m
      JOIN public.purchases p ON m.purchase_id = p.id
      WHERE m.id = $1
    `;
      let checkRes = await client.query(checkQuery, [resolvedReceivingId]);

      // Fallback 1: Uninspected entry for purchaseId
      if (checkRes.rows.length === 0 && purchaseId) {
        const fallbackQuery = `
        SELECT m.*, p.order_status, p.id as po_id
        FROM public.material_received_information m
        JOIN public.purchases p ON m.purchase_id = p.id
        WHERE m.purchase_id = $1 AND (m.quality_information IS NULL OR m.quality_information->>'status' IS NULL OR m.quality_information->>'status' = '')
        ORDER BY m.id ASC
        LIMIT 1
      `;
        const fallbackRes = await client.query(fallbackQuery, [purchaseId]);
        if (fallbackRes.rows.length > 0) {
          checkRes = fallbackRes;
          resolvedReceivingId = checkRes.rows[0].id;
        }
      }

      // Fallback 2: receivingId passed was purchase_id
      if (checkRes.rows.length === 0) {
        const fallbackByPurchaseQuery = `
        SELECT m.*, p.order_status, p.id as po_id
        FROM public.material_received_information m
        JOIN public.purchases p ON m.purchase_id = p.id
        WHERE m.purchase_id = $1 AND (m.quality_information IS NULL OR m.quality_information->>'status' IS NULL OR m.quality_information->>'status' = '')
        ORDER BY m.id ASC
        LIMIT 1
      `;
        const fallbackByPurchaseRes = await client.query(fallbackByPurchaseQuery, [
          resolvedReceivingId,
        ]);
        if (fallbackByPurchaseRes.rows.length > 0) {
          checkRes = fallbackByPurchaseRes;
          resolvedReceivingId = checkRes.rows[0].id;
        }
      }

      if (checkRes.rows.length === 0) {
        throw new Error(`Material received entry with ID ${receivingId} not found`);
      }

      const parentRow = checkRes.rows[0];

      // A replacement can only be inspected once it has been received in-house
      if (
        parentRow.status === "Replacement" &&
        !parentRow.replacement_material_information?.inhouse_replacement_info
      ) {
        throw new BadRequestError(
          `Replacement #${parentRow.id} has not been received in-house yet. Record its In-house Receiving first.`
        );
      }

      // Begin atomic transaction
      await client.query("BEGIN");

      let childMrid = null;
      const isReplacementRaised =
        status === "Not Okay" && not_okay_details && Boolean(not_okay_details.replacement_raised);

      // 2. If replacement is raised, create the child entry
      if (isReplacementRaised) {
        const replacedQty =
          parseFloat(not_okay_details.replaced_quantity_mt) ||
          parseFloat(parentRow.material_received_qty_mt) ||
          0;

        // Planned date chosen by the Coordinator at inspection (IST date, YYYY-MM-DD).
        // Stored as-is in quality_information, and as end of that day IST in the
        // material_received_planned_date column (drives "Planned"/"Late" on other screens).
        // Fallback for callers that don't send one: parent.created_at + 36 working hours.
        const chosenPlannedDate = not_okay_details.replacement_planned_date || null;
        const plannedDate = chosenPlannedDate
          ? `${chosenPlannedDate}T23:59:59+05:30`
          : addWorkingHours(parentRow.created_at || new Date(), 36);

        const childQualityInfo = {
          parent_mrid: resolvedReceivingId,
          replacement_type: not_okay_details.replacement_type || "Partial",
          replacement_planned_date: chosenPlannedDate,
          status: null,
        };

        const insertChildQuery = `
        INSERT INTO public.material_received_information (
          purchase_id,
          rate,
          status,
          material_received_qty_mt,
          balance,
          material_received_planned_date,
          quality_information,
          created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
        RETURNING id;
      `;

        const insertChildRes = await client.query(insertChildQuery, [
          parentRow.purchase_id,
          parentRow.rate,
          "Replacement",
          replacedQty,
          0,
          plannedDate, // chosen date (end of day IST), or created_at + 36 working hours as fallback
          JSON.stringify(childQualityInfo),
        ]);

        childMrid = insertChildRes.rows[0].id;
      }

      // 3. Prepare parent quality_information including child_mrid
      const qualityInformation = {
        status: status === "Not Okay" ? "Not Okay" : "Okay",
        status_updated_at: new Date().toISOString(),
        quality_report_pdf: quality_report_pdf || null,
        purity_received:
          purity_received !== undefined && purity_received !== null && purity_received !== ""
            ? parseFloat(purity_received)
            : null,
        not_okay_details: status === "Not Okay" && not_okay_details ? not_okay_details : null,
        child_mrid: childMrid, // Added to parent quality_information
      };

      // 4. Update the parent entry
      const updateParentQuery = `
      UPDATE public.material_received_information
      SET quality_information = $1
      WHERE id = $2
      RETURNING *;
    `;
      const updateRes = await client.query(updateParentQuery, [
        JSON.stringify(qualityInformation),
        resolvedReceivingId,
      ]);

      await client.query("COMMIT");

      return updateRes.rows[0];
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("Error in submitQualityInspection:", err.message);
      throw err;
    } finally {
      client.release();
    }
  };

  // getReplacementMaterialData = async () => {
  //   try {
  //     const query = `
  //     SELECT
  //       m.id,
  //       m.purchase_id,
  //       m.rate,
  //       m.status,
  //       m.geo_tagged_images,
  //       m.created_at,
  //       m.material_received_qty_mt,
  //       m.balance,
  //       m.material_received_planned_date,
  //       m.material_received_actual_date,
  //       m.quality_information,
  //       v.vendor_name,
  //       p.vendor_id,
  //       p.material,
  //       p.purity,
  //       p.purchase_type,
  //       p.order_status
  //     FROM public.material_received_information m
  //     LEFT JOIN public.purchases p ON m.purchase_id = p.id
  //     LEFT JOIN public.vendors_data v ON p.vendor_id = v.id
  //     WHERE m.status = 'Replacement'
  //     ORDER BY m.created_at DESC
  //   `;
  //     const { rows } = await pool.query(query);
  //     return rows;
  //   } catch (err) {
  //     console.error("Error in fetching replacement material data:", err.message);
  //     throw err;
  //   }
  // };

  // Replacement rows for the PPC replacement tabs: open (not inspected yet) or history (inspected).
  // Without `page` it returns every row (old callers); with it, one page plus the card totals.
  listReplacementRows = async ({ history, page = null, pageSize = 10, search = "", from = null, to = null }) => {
    const values = [];
    let condition = history
      ? `m.status = 'Replacement' AND NULLIF(m.quality_information->>'status', '') IS NOT NULL`
      : `m.status = 'Replacement' AND NULLIF(m.quality_information->>'status', '') IS NULL`;

    const term = typeof search === "string" ? search.trim() : "";
    if (term) {
      values.push(`%${term}%`);
      const ref = `$${values.length}`;
      condition += ` AND (
        m.id::text ILIKE ${ref}
        OR m.purchase_id::text ILIKE ${ref}
        OR v.vendor_name ILIKE ${ref}
        OR p.material ILIKE ${ref}
        OR p.purity ILIKE ${ref}
        OR m.quality_information->>'status' ILIKE ${ref}
        OR m.quality_information->>'replacement_type' ILIKE ${ref}
        OR m.quality_information->>'parent_mrid' ILIKE ${ref}
        OR p.accounts_info->'po_information_from_tally'->>'orderno' ILIKE ${ref}
      )`;
    }
    // Open tab: when the replacement was raised. History tab: when it was inspected.
    condition += dateRangeCondition(
      history ? "(NULLIF(m.quality_information->>'status_updated_at', ''))::timestamptz" : "m.created_at",
      { from, to },
      values
    );

    const fromSql = `
      FROM public.material_received_information m
      LEFT JOIN public.purchases p ON m.purchase_id = p.id
      LEFT JOIN public.vendors_data v ON p.vendor_id = v.id
      WHERE ${condition}`;

    const paged = page !== null && page !== undefined;
    const dataValues = [...values];
    let limitSql = "";
    if (paged) {
      dataValues.push(pageSize, (page - 1) * pageSize);
      limitSql = `LIMIT $${dataValues.length - 1} OFFSET $${dataValues.length}`;
    }

    const query = `
      SELECT
        m.id,
        m.id AS receiving_id,
        m.purchase_id,
        m.rate,
        m.status,
        m.geo_tagged_images,
        m.created_at,
        m.material_received_qty_mt,
        m.balance,
        m.material_received_planned_date,
        m.material_received_actual_date,
        m.quality_information,
        m.quality_information->>'parent_mrid' AS parent_mrid,
        m.replacement_material_information,
        v.vendor_name,
        v.id AS vendor_id,
        p.material,
        p.purity,
        p.purchase_type,
        p.order_status,
        -- PO context for the view modal cards
        p.quantity AS po_quantity,
        p.purchased_by,
        p.payment_terms,
        to_char(p.material_receive_date, 'YYYY-MM-DD') AS material_receive_date, p.created_at AS po_created_at,
        p.accounts_info,
        p.accounts_info->'po_information_from_tally'->>'orderno' AS po_order_no,
        p.accounts_info->'po_information_from_tally'->>'pdf_url' AS po_pdf_url,
        -- Original (non-replacement) receipts of this PO, same shape as other PPC queries
        COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'id', e.id,
                'purchase_id', e.purchase_id,
                'rate', e.rate,
                'status', e.status,
                'material_received_qty_mt', e.material_received_qty_mt,
                'material_recieved_qty', e.material_received_qty_mt,
                'balance', e.balance,
                'material_received_planned_date', e.material_received_planned_date,
                'material_receive_date_planned', e.material_received_planned_date,
                'material_received_actual_date', e.material_received_actual_date,
                'material_receive_date_actual', e.material_received_actual_date,
                'dispatch_info', e.geo_tagged_images->'dispatch_info',
                'replacement_material_information', e.replacement_material_information,
                'geo_tagged_images', e.geo_tagged_images,
                'quality_information', e.quality_information,
                'created_at', e.created_at,
                'dispatched_quantity', e.dispatched_quantity,
                'invoice_no', e.invoice_no,
                'documents', e.documents
              ) ORDER BY e.created_at ASC
            )
            FROM public.material_received_information e
            WHERE e.purchase_id = m.purchase_id
              AND e.status IS DISTINCT FROM 'Replacement'
          ),
          '[]'::json
        ) AS material_received_entries
      ${fromSql}
      ORDER BY m.created_at DESC, m.id DESC
      ${limitSql}
    `;
    const { rows } = await pool.query(query, dataValues);
    if (!paged) return rows;

    const summarySql = history
      ? `SELECT
          COUNT(*) AS total_items,
          COUNT(*) AS completed,
          COALESCE(SUM(m.material_received_qty_mt), 0) AS replaced_mt,
          COUNT(*) FILTER (WHERE m.quality_information->>'status' = 'Okay') AS okay,
          COUNT(*) FILTER (WHERE m.quality_information->>'status' = 'Not Okay') AS not_okay
        ${fromSql}`
      : `SELECT
          COUNT(*) AS total_items,
          COUNT(*) AS open,
          COUNT(*) FILTER (WHERE ${REPLACEMENT_STATE} = 'Awaiting Dispatch') AS awaiting_dispatch,
          COUNT(*) FILTER (WHERE ${REPLACEMENT_STATE} = 'In Transit') AS in_transit,
          COUNT(*) FILTER (WHERE ${REPLACEMENT_STATE} = 'Received') AS received,
          COUNT(*) FILTER (WHERE ${REPLACEMENT_OVERDUE}) AS overdue,
          COALESCE(SUM(m.material_received_qty_mt), 0) AS replacement_mt
        ${fromSql}`;
    const summaryResult = await pool.query(summarySql, values);
    const { total_items: totalItems, ...summary } = toSummary(summaryResult.rows[0]);
    return { rows, totalItems, summary };
  };

  getDEOReplacementOrders = async (options = {}) => {
    try {
      return await this.listReplacementRows({ ...options, history: false });
    } catch (err) {
      console.error("Error fetching DEO replacement orders:", err.message);
      throw err;
    }
  };

  getDEOReplacementOrderHistory = async (options = {}) => {
    try {
      return await this.listReplacementRows({ ...options, history: true });
    } catch (err) {
      console.error("Error fetching DEO replacement order history:", err.message);
      throw err;
    }
  };

  getQualityOkayMaterialReceipts = async ({ page = 1, pageSize = 10, search = "", collected = false }) => {
    try {
      const offset = (page - 1) * pageSize;
      const queryParams = [];
      let paramIndex = 1;

      let whereClause = `
      WHERE mr.quality_information->>'status' = 'Okay'
    `;

      if (search) {
        whereClause += `
        AND (
          v.vendor_name ILIKE $${paramIndex}
          OR p.material ILIKE $${paramIndex}
          OR p.purchased_by ILIKE $${paramIndex}
          OR mr.id::text ILIKE $${paramIndex}
          OR mr.purchase_id::text ILIKE $${paramIndex}
          OR COALESCE(mr.invoice_no::text, '') ILIKE $${paramIndex}
          OR COALESCE(mr.remarks, '') ILIKE $${paramIndex}
        )
      `;
        queryParams.push(`%${search}%`);
        paramIndex++;
      }

      // Both tab badges (search applies, tab does not)
      const countQuery = `
      SELECT
        COUNT(*) FILTER (WHERE ${IS_COLLECTED}) AS collected,
        COUNT(*) FILTER (WHERE NOT ${IS_COLLECTED}) AS uncollected
      FROM public.material_received_information mr
      LEFT JOIN public.purchases p ON mr.purchase_id = p.id
      LEFT JOIN public.vendors_data v ON p.vendor_id = v.id
      ${whereClause};
    `;
      const countResult = await pool.query(countQuery, queryParams);
      const tabCounts = {
        collected: parseInt(countResult.rows[0]?.collected || 0, 10),
        uncollected: parseInt(countResult.rows[0]?.uncollected || 0, 10),
      };
      const totalItems = collected ? tabCounts.collected : tabCounts.uncollected;

      // The list and the cards cover the selected tab only
      whereClause += `
        AND ${collected ? "" : "NOT "}${IS_COLLECTED}
      `;

      const dataQuery = `
      SELECT
        v.vendor_name,
        p.material,
        p.purchased_by,
        mr.*,
        COALESCE(mr.cn, 0) AS cn,
        COALESCE(mr.dn, 0) AS dn,
        COALESCE(mr.tds, 0) AS tds,
        COALESCE(mr.payment_history, '[]'::jsonb) AS payment_history,
        NULLIF(mr.quality_information->>'status_updated_at', '')::timestamptz AS quality_status_updated_at,
        ROUND(${PAYMENT_BALANCE}, 2) AS balance,
        ${IS_COLLECTED} AS is_collected,
        (${IS_COLLECTED} AND NOT ${MANUALLY_COLLECTED}) AS collected_auto
      FROM public.material_received_information mr
      LEFT JOIN public.purchases p ON mr.purchase_id = p.id
      LEFT JOIN public.vendors_data v ON p.vendor_id = v.id
      ${whereClause}
      ORDER BY
        ${collected ? "NULLIF(mr.collection_info->>'collected_at', '')::timestamptz DESC NULLS LAST," : ""}
        COALESCE(
          NULLIF(mr.quality_information->>'status_updated_at', '')::timestamptz,
          mr.created_at
        ) DESC,
        mr.id DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1};
    `;
      queryParams.push(pageSize, offset);

      // Card totals over every receipt matching the search (not just this page)
      const summaryResult = await pool.query(
        `
      WITH receipt AS (
        SELECT
          ${PAYMENT_TALLY_AMOUNT} AS tally_amount,
          ${PAYMENT_BALANCE_ADJUSTMENTS} AS adjustments,
          ${TODAY_IST} BETWEEN ${istDate("mr.created_at")}
            AND ${istDate("mr.created_at")} + ${PAYMENT_TAT_DAYS} AS within_tat
        FROM public.material_received_information mr
        LEFT JOIN public.purchases p ON mr.purchase_id = p.id
        LEFT JOIN public.vendors_data v ON p.vendor_id = v.id
        ${whereClause}
      )
      SELECT
        COALESCE(SUM(GREATEST(tally_amount + adjustments, 0))
          FILTER (WHERE tally_amount IS NOT NULL AND NOT within_tat), 0) AS overdue_amount,
        COUNT(*) FILTER (WHERE NOT within_tat) AS overdue_count,
        COUNT(*) FILTER (WHERE tally_amount IS NULL AND NOT within_tat) AS overdue_awaiting_tally,
        COALESCE(SUM(GREATEST(tally_amount + adjustments, 0))
          FILTER (WHERE tally_amount IS NOT NULL AND within_tat), 0) AS within_tat_amount,
        COUNT(*) FILTER (WHERE within_tat) AS within_tat_count,
        COUNT(*) FILTER (WHERE tally_amount IS NULL AND within_tat) AS within_tat_awaiting_tally,
        COUNT(*) FILTER (WHERE tally_amount IS NULL) AS awaiting_tally_count
      FROM receipt
    `,
        queryParams.slice(0, queryParams.length - 2)
      );

      const { rows } = await pool.query(dataQuery, queryParams);
      return { rows, totalItems, tabCounts, summary: toSummary(summaryResult.rows[0]) };
    } catch (err) {
      console.error("Error in fetching quality Okay material receipts:", err.message);
      throw err;
    }
  };

  /**
   * After a payment or TDS change: stamp an automatic collection when the balance reaches 0, and
   * drop an automatic stamp when it no longer is. A manual collection is left as it is.
   */
  syncAutoCollection = async (client, id, user) => {
    const stamp = {
      auto: true,
      collected_at: new Date().toISOString(),
      collected_by: user?.id ?? null,
      collected_by_name: user?.username ?? null,
      balance_at_collection: 0,
      remarks: null,
    };
    const { rows } = await client.query(
      `UPDATE public.material_received_information mr
       SET collection_info = CASE
         WHEN ${BALANCE_CLEARED} THEN COALESCE(mr.collection_info, $2::jsonb)
         WHEN mr.collection_info->>'auto' = 'true' THEN NULL
         ELSE mr.collection_info
       END
       WHERE mr.id = $1
       RETURNING mr.*, ROUND(${PAYMENT_BALANCE}, 2) AS balance, ${IS_COLLECTED} AS is_collected`,
      [id, JSON.stringify(stamp)]
    );
    return rows[0] || null;
  };

  /** Runs one change to a receipt, then syncAutoCollection, in one transaction */
  updateReceiptAndSyncCollection = async (id, user, sql, params) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rowCount } = await client.query(sql, params);
      if (rowCount === 0) {
        await client.query("ROLLBACK");
        return null;
      }
      const row = await this.syncAutoCollection(client, id, user);
      await client.query("COMMIT");
      return row;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  };

  updateMaterialReceiptTds = async ({ id, tds, user }) => {
    try {
      return await this.updateReceiptAndSyncCollection(
        id,
        user,
        `UPDATE public.material_received_information SET tds = $1 WHERE id = $2`,
        [tds, id]
      );
    } catch (err) {
      console.error("Error updating material receipt TDS:", err.message);
      throw err;
    }
  };

  addMaterialReceiptPayment = async ({ id, paymentEntry, user }) => {
    try {
      return await this.updateReceiptAndSyncCollection(
        id,
        user,
        `UPDATE public.material_received_information
         SET payment_history = COALESCE(payment_history, '[]'::jsonb) || $1::jsonb
         WHERE id = $2`,
        [JSON.stringify([paymentEntry]), id]
      );
    } catch (err) {
      console.error("Error adding material receipt payment:", err.message);
      throw err;
    }
  };

  /**
   * Mark a quality-approved receipt collected (or undo a manual collection).
   * Remarks are required while a balance is left; a receipt whose balance is 0 is collected
   * automatically, so it cannot be undone.
   */
  setMaterialReceiptCollection = async ({ id, collected, remarks, user }) => {
    const note = typeof remarks === "string" ? remarks.trim() : "";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT mr.id, mr.quality_information->>'status' AS quality_status,
                ROUND(${PAYMENT_BALANCE}, 2) AS balance,
                ${BALANCE_CLEARED} AS balance_cleared,
                ${IS_COLLECTED} AS is_collected
         FROM public.material_received_information mr
         WHERE mr.id = $1
         FOR UPDATE`,
        [id]
      );
      const receipt = rows[0];
      if (!receipt) throw new NotFoundError(`MR #${id} not found`);
      if (receipt.quality_status !== "Okay") {
        throw new BadRequestError(`MR #${id} has not passed quality, so it is not in Purchase Summary`);
      }

      let collectionInfo = null;
      if (collected) {
        if (receipt.is_collected) throw new BadRequestError(`MR #${id} is already collected`);
        const balance = receipt.balance === null ? null : Number(receipt.balance);
        if (!note) {
          throw new BadRequestError(
            balance === null
              ? `Tally has not sent the invoice value for MR #${id} yet: remarks are required to mark it collected`
              : `MR #${id} still has a balance of ₹${balance.toFixed(2)}: remarks are required to mark it collected`
          );
        }
        collectionInfo = {
          auto: false,
          collected_at: new Date().toISOString(),
          collected_by: user?.id ?? null,
          collected_by_name: user?.username ?? null,
          balance_at_collection: balance,
          remarks: note,
        };
      } else {
        if (!receipt.is_collected) throw new BadRequestError(`MR #${id} is not collected`);
        if (receipt.balance_cleared) {
          throw new BadRequestError(
            `MR #${id} has a balance of ₹0, so it is collected automatically and cannot be moved back`
          );
        }
      }

      const updated = await client.query(
        `UPDATE public.material_received_information
         SET collection_info = $1::jsonb
         WHERE id = $2
         RETURNING id, collection_info`,
        [collectionInfo ? JSON.stringify(collectionInfo) : null, id]
      );
      await client.query("COMMIT");
      return updated.rows[0];
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("Error in setMaterialReceiptCollection service:", err.message);
      throw err;
    } finally {
      client.release();
    }
  };

  updateMaterialReceiptRemarks = async ({ id, remarks }) => {
    try {
      const query = `
      UPDATE public.material_received_information
      SET remarks = $1
      WHERE id = $2
      RETURNING *;
    `;
      const { rows } = await pool.query(query, [remarks, id]);
      return rows[0] || null;
    } catch (err) {
      console.error("Error updating material receipt remarks:", err.message);
      throw err;
    }
  };

  // 1. NEW: Step 1 - Insert Dispatched row (material_received_qty_mt and balance stay NULL)
  // Early duplicate-invoice check, before proofs are uploaded. The saves repeat it inside their
  // transaction (with the lock), so this one only saves a wasted upload.
  // Normal dispatch passes purchaseId; replacement dispatch passes receivingId (its own row).
  assertDispatchInvoiceAvailable = async ({ purchaseId = null, receivingId = null, invoiceNo }) => {
    let poId = purchaseId;
    if (!poId && receivingId) {
      const { rows } = await pool.query(
        "SELECT purchase_id FROM public.material_received_information WHERE id = $1",
        [receivingId]
      );
      poId = rows[0]?.purchase_id ?? null;
    }
    if (!poId) return;
    await assertInvoiceUniqueForVendorFY(pool, { purchaseId: poId, invoiceNo, excludeId: receivingId });
  };

  addVehicleDispatchEntry = async ({
    purchaseId,
    proofs,
    material_receive_date_planned,
    dispatched_quantity,
    rate,
    invoice_number,
    user,
  }) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const getQuery = `
      SELECT id, rate, to_char(material_receive_date, 'YYYY-MM-DD') AS material_receive_date, order_status
      FROM public.purchases
      WHERE id = $1
    `;
      const getRes = await client.query(getQuery, [purchaseId]);
      if (getRes.rows.length === 0) {
        throw new Error(`Purchase order #${purchaseId} not found`);
      }
      const purchase = getRes.rows[0];
      if (purchase.order_status === ORDER_COMPLETE) {
        throw new BadRequestError(`PO #${purchaseId} is already marked complete`);
      }

      // One receipt per vendor invoice number per financial year
      await assertInvoiceUniqueForVendorFY(client, { purchaseId, invoiceNo: invoice_number });

      const resolvedRate = Number.isFinite(parseFloat(rate))
        ? parseFloat(rate)
        : parseFloat(purchase.rate) || 0;

      // Same shape as a replacement dispatch: geo_tagged_images.dispatch_info.
      // The planned date is not copied in; it lives in material_received_planned_date.
      const geo_tagged_images = {
        dispatch_info: {
          invoice_number: invoice_number || null,
          dispatched_quantity: Number(parseFloat(dispatched_quantity).toFixed(2)),
          rate: resolvedRate,
          proofs,
          submitted_by: user?.id ?? null,
          submitted_by_name: user?.username ?? null,
          submitted_at: new Date().toISOString(),
        },
      };

      const insertQuery = `
      INSERT INTO public.material_received_information (
        purchase_id,
        rate,
        status,
        geo_tagged_images,
        documents,
        dispatched_quantity,
        material_received_qty_mt,
        balance,
        material_received_planned_date,
        material_received_actual_date,
        invoice_no,
        created_at
      ) VALUES (
        $1,
        $2,
        'Dispatched',
        $3,
        $4,
        $5,
        NULL,
        NULL,
        COALESCE($6::timestamptz, $7::timestamptz, CURRENT_TIMESTAMP),
        NULL,
        $8,
        CURRENT_TIMESTAMP
      )
      RETURNING *
    `;

      const insertValues = [
        purchaseId,
        resolvedRate,
        JSON.stringify(geo_tagged_images),
        JSON.stringify({}),
        parseFloat(dispatched_quantity),
        // Material receive TAT is planned on the date entered when the PO was created;
        // the form's copy is only a fallback for POs without one
        toPlannedDueAt(purchase.material_receive_date),
        toPlannedDueAt(material_receive_date_planned),
        invoice_number || null,
      ];

      await client.query(insertQuery, insertValues);

      const poRes = await client.query(`SELECT * FROM public.purchases WHERE id = $1`, [
        purchaseId,
      ]);
      const updatedPurchase = poRes.rows[0];

      const entriesQuery = `
      SELECT
        m.id,
        m.purchase_id,
        m.rate,
        m.status,
        m.dispatched_quantity,
        m.material_received_qty_mt,
        m.material_received_qty_mt AS material_recieved_qty,
        m.balance,
        m.material_received_planned_date,
        m.material_received_planned_date AS material_receive_date_planned,
        m.material_received_actual_date,
        m.material_received_actual_date AS material_receive_date_actual,
        m.geo_tagged_images->'dispatch_info' AS dispatch_info,
        m.replacement_material_information,
        m.geo_tagged_images,
        m.documents,
        m.invoice_no,
        m.quality_information,
        m.created_at
      FROM public.material_received_information m
      WHERE m.purchase_id = $1
      ORDER BY m.created_at ASC
    `;
      const entriesRes = await client.query(entriesQuery, [purchaseId]);
      updatedPurchase.material_received_entries = entriesRes.rows;

      await client.query("COMMIT");
      return updatedPurchase;
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("Error in addVehicleDispatchEntry service:", err.message);
      throw err;
    } finally {
      client.release();
    }
  };

  // 2. NEW: Fetch Dispatched entries waiting for Material Receiving
  getPendingReceivingData = async ({ page = 1, pageSize = 10, search = "", from = null, to = null }) => {
    try {
      const offset = (page - 1) * pageSize;
      const values = [];
      let searchCondition = "";

      if (search && search.trim() !== "") {
        values.push(`%${search.trim()}%`);
        searchCondition = `
        AND (
          m.id::TEXT ILIKE $1
          OR p.id::TEXT ILIKE $1
          OR m.invoice_no ILIKE $1
          OR p.material ILIKE $1
          OR p.purity ILIKE $1
          OR p.purchase_type ILIKE $1
          OR p.purchased_by ILIKE $1
          OR p.remarks ILIKE $1
          OR vd.vendor_name ILIKE $1
          OR m.purchase_details_tally->'receiving_details'->>'voucherNumber' ILIKE $1
          OR m.purchase_details_tally->'receiving_details'->>'CRN' ILIKE $1
          OR m.purchase_details_tally->'receiving_details'->>'vendorName' ILIKE $1
          OR m.purchase_details_tally->'receiving_details'->>'itemName' ILIKE $1
          OR m.purchase_details_tally->'receiving_details'->>'supplierInvoiceNo' ILIKE $1
        )
      `;
      }

      // Date range (IST days) on m.created_at
      const dateCondition = dateRangeCondition(
        "m.created_at",
        { from, to },
        values
      );

      const baseCondition = `
      WHERE m.status = 'Dispatched'
        AND m.material_received_qty_mt IS NULL
    `;

      const countQuery = `
      SELECT COUNT(*)::INTEGER AS total_items
      FROM public.material_received_information m
      JOIN public.purchases p ON m.purchase_id = p.id
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
    `;
      const countResult = await pool.query(countQuery, values);
      const totalItems = countResult.rows[0].total_items;

      const dataValues = [...values];
      dataValues.push(pageSize);
      const limitParam = dataValues.length;
      dataValues.push(offset);
      const offsetParam = dataValues.length;

      const dataQuery = `
      SELECT
        m.id,
        m.id AS receiving_id,
        m.purchase_id,
        m.rate,
        m.status,
        m.dispatched_quantity,
        m.material_received_qty_mt,
        m.balance,
        m.material_received_planned_date,
        m.material_received_actual_date,
        m.geo_tagged_images,
        m.geo_tagged_images->'dispatch_info' AS dispatch_info,
        m.documents,
        m.invoice_no,
        m.purchase_details_tally,
        m.created_at,
        -- Purchase Order Information
        p.id AS po_id,
        p.purchase_type,
        p.material,
        p.purity,
        p.quantity AS po_quantity,
        p.rate AS po_rate,
        p.purchased_by,
        p.remarks,
        p.order_status,
        to_char(p.material_receive_date, 'YYYY-MM-DD') AS material_receive_date, p.created_at AS po_created_at,
        p.payment_terms,
        p.accounts_info,
        -- Vendor Information
        COALESCE(vd.vendor_name, 'N/A') AS vendor_name,
        vd.id AS vendor_id,
        -- Existing entries on this PO (for balance auto-calculation & history display)
        COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'id', m2.id,
                'purchase_id', m2.purchase_id,
                'rate', m2.rate,
                'status', m2.status,
                'dispatched_quantity', m2.dispatched_quantity,
                'material_received_qty_mt', m2.material_received_qty_mt,
                'material_recieved_qty', m2.material_received_qty_mt,
                'balance', m2.balance,
                'material_received_planned_date', m2.material_received_planned_date,
                'material_received_actual_date', m2.material_received_actual_date,
                'geo_tagged_images', m2.geo_tagged_images,
                'replacement_material_information', m2.replacement_material_information,
                'documents', m2.documents,
                'invoice_no', m2.invoice_no,
                'purchase_details_tally', m2.purchase_details_tally,
                'created_at', m2.created_at
              ) ORDER BY m2.created_at ASC
            )
            FROM public.material_received_information m2
            WHERE m2.purchase_id = p.id
          ),
          '[]'::json
        ) AS material_received_entries
      FROM public.material_received_information m
      JOIN public.purchases p ON m.purchase_id = p.id
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT $${limitParam}
      OFFSET $${offsetParam}
    `;

      const dataResult = await pool.query(dataQuery, dataValues);

      // Card totals over the same filtered set (all pages)
      const summaryResult = await pool.query(
        `
      SELECT
        COUNT(*) AS in_transit,
        COALESCE(SUM(m.dispatched_quantity), 0) AS dispatched_mt,
        COUNT(*) FILTER (WHERE ${RECEIVE_PLANNED_DATE} < ${TODAY_IST}) AS overdue
      FROM public.material_received_information m
      JOIN public.purchases p ON m.purchase_id = p.id
      LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
      ${baseCondition}
      ${searchCondition}
      ${dateCondition}
    `,
        values
      );

      return {
        rows: dataResult.rows,
        totalItems,
        summary: toSummary(summaryResult.rows[0]),
      };
    } catch (err) {
      console.error("Error in getPendingReceivingData service:", err.message);
      throw err;
    }
  };

  // 3. UPDATED: Step 2 - Update existing Dispatched row with Received Qty, Balance, Actual Date & Status
  addMaterialReceiveEntry = async ({
    receivingId,
    purchaseId,
    material_receive_date_planned,
    material_receive_date_actual,
    material_received_qty,
    rate,
    balance,
    status,
    receiving_proofs,
  }) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const existingRes = await client.query(
        `SELECT id, purchase_id, status, documents FROM public.material_received_information WHERE id = $1 FOR UPDATE`,
        [receivingId]
      );
      if (existingRes.rows.length === 0) {
        throw new Error(`Dispatch/Receiving entry #${receivingId} not found`);
      }

      const existingRow = existingRes.rows[0];
      if (existingRow.status !== "Dispatched") {
        throw new Error(`Entry #${receivingId} is already processed (${existingRow.status})`);
      }

      const existingPurchaseId = Number(existingRow.purchase_id);
      const resolvedPurchaseId = purchaseId ? Number(purchaseId) : existingPurchaseId;
      if (existingPurchaseId !== resolvedPurchaseId) {
        throw new Error(`Entry #${receivingId} does not belong to PO #${resolvedPurchaseId}`);
      }

      const poStatusRes = await client.query(
        `SELECT order_status FROM public.purchases WHERE id = $1 FOR UPDATE`,
        [resolvedPurchaseId]
      );
      if (poStatusRes.rows[0]?.order_status === ORDER_COMPLETE) {
        throw new BadRequestError(`PO #${resolvedPurchaseId} is already marked complete`);
      }

      let existingDocs = existingRow.documents || {};
      if (typeof existingDocs === "string") {
        try {
          existingDocs = JSON.parse(existingDocs);
        } catch {
          existingDocs = {};
        }
      }
      if (!existingDocs || typeof existingDocs !== "object" || Array.isArray(existingDocs)) {
        existingDocs = {};
      }

      const updatedDocuments = {
        ...existingDocs,
        receiving_proofs: receiving_proofs || null,
      };

      const parsedQty = parseFloat(material_received_qty);
      const parsedRate = parseFloat(rate);
      const parsedBalance = parseFloat(balance) || 0;
      const finalStatus = status || "Complete";

      const updateEntryQuery = `
      UPDATE public.material_received_information
      SET
        rate = $1,
        status = $2,
        material_received_qty_mt = $3,
        balance = $4,
        material_received_planned_date = COALESCE(material_received_planned_date, $5::timestamptz),
        material_received_actual_date = COALESCE($6::timestamptz, CURRENT_TIMESTAMP),
        documents = $7
      WHERE id = $8
      RETURNING *
    `;

      await client.query(updateEntryQuery, [
        parsedRate,
        finalStatus,
        parsedQty,
        parsedBalance,
        // Planned was set at dispatch; this only fills it for rows that never had one
        toPlannedDueAt(material_receive_date_planned),
        // Receipt time (not just the date): the Quality Check TAT counts from it
        toReceivedAt(material_receive_date_actual),
        JSON.stringify(updatedDocuments),
        receivingId,
      ]);

      // A receipt never closes the PO: only markPurchaseOrderComplete does
      const updatePOQuery = `
      UPDATE public.purchases
      SET order_status = $1, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
      RETURNING *
    `;
      const updatePORes = await client.query(updatePOQuery, [
        PURCHASE_ORDER_STAGES.partial_order_receive_stage,
        resolvedPurchaseId,
      ]);
      const updatedPurchase = updatePORes.rows[0];

      const entriesQuery = `
      SELECT
        m.id,
        m.purchase_id,
        m.rate,
        m.status,
        m.dispatched_quantity,
        m.material_received_qty_mt,
        m.material_received_qty_mt AS material_recieved_qty,
        m.balance,
        m.material_received_planned_date,
        m.material_received_planned_date AS material_receive_date_planned,
        m.material_received_actual_date,
        m.material_received_actual_date AS material_receive_date_actual,
        m.geo_tagged_images->'dispatch_info' AS dispatch_info,
        m.replacement_material_information,
        m.geo_tagged_images,
        m.documents,
        m.invoice_no,
        m.quality_information,
        m.created_at
      FROM public.material_received_information m
      WHERE m.purchase_id = $1
      ORDER BY m.created_at ASC
    `;
      const entriesRes = await client.query(entriesQuery, [resolvedPurchaseId]);
      updatedPurchase.material_received_entries = entriesRes.rows;

      await client.query("COMMIT");
      // Received quantity differs from dispatched: Accounts must raise a CN/DN (never throws)
      this.notifyPurchaseCnDnIfRequired(receivingId);
      return updatedPurchase;
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("Error in addMaterialReceiveEntry service:", err.message);
      throw err;
    } finally {
      client.release();
    }
  };

  /**
   * Close a PO by hand: it leaves Assigned Work and moves to Work History.
   * Refused while a dispatch is still in transit; remarks are required when closing short.
   */
  markPurchaseOrderComplete = async ({ purchaseId, remarks, user }) => {
    const note = typeof remarks === "string" ? remarks.trim() : "";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT p.id, p.quantity, p.order_status,
                p.accounts_info ? 'po_completed_at' AS po_created,
                agg.received_mt, agg.in_transit_mt, agg.in_transit_ids
         FROM public.purchases p
         ${PO_DISPATCH_AGGREGATES}
         WHERE p.id = $1
         FOR UPDATE OF p`,
        [purchaseId]
      );
      const po = rows[0];
      if (!po) throw new NotFoundError(`PO #${purchaseId} not found`);
      if (!po.po_created) throw new BadRequestError(`PO #${purchaseId} is not created in Tally yet`);
      if (po.order_status === ORDER_COMPLETE) {
        throw new BadRequestError(`PO #${purchaseId} is already marked complete`);
      }
      if (po.in_transit_ids.length > 0) {
        const ids = po.in_transit_ids.map((id) => `MR #${id}`).join(", ");
        throw new BadRequestError(
          `Receive the dispatches still in transit before closing PO #${purchaseId}: ${ids}`
        );
      }

      const orderedMt = Number(po.quantity) || 0;
      const receivedMt = Number(po.received_mt) || 0;
      const shortMt = Math.max(0, Math.round((orderedMt - receivedMt) * 1000) / 1000);
      if (shortMt > 0 && !note) {
        throw new BadRequestError(
          `PO #${purchaseId} is ${shortMt} MT short of the ordered quantity: remarks are required to close it`
        );
      }

      const orderCompletion = {
        completed_at: new Date().toISOString(),
        completed_by: user?.id ?? null,
        completed_by_name: user?.username ?? null,
        remarks: note || null,
        ordered_mt: orderedMt,
        received_mt: receivedMt,
        short_mt: shortMt,
      };
      const updated = await client.query(
        `UPDATE public.purchases
         SET order_status = $1,
             accounts_info = jsonb_set(COALESCE(accounts_info, '{}'::jsonb), '{order_completion}', $2::jsonb),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3
         RETURNING id, order_status, accounts_info->'order_completion' AS order_completion`,
        [ORDER_COMPLETE, JSON.stringify(orderCompletion), purchaseId]
      );
      await client.query("COMMIT");
      return updated.rows[0];
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("Error in markPurchaseOrderComplete service:", err.message);
      throw err;
    } finally {
      client.release();
    }
  };

  getReceivingHistoryData = async ({ page = 1, pageSize = 10, search = "", from = null, to = null }) => {
    try {
      const offset = (page - 1) * pageSize;
      const values = [];
      let searchCondition = "";

      if (search && search.trim() !== "") {
        values.push(`%${search.trim()}%`);
        searchCondition = `
        WHERE (
          r.id::TEXT ILIKE $1
          OR r.po_id::TEXT ILIKE $1
          OR r.invoice_no ILIKE $1
          OR r.material ILIKE $1
          OR r.purity ILIKE $1
          OR r.purchase_type ILIKE $1
          OR r.purchased_by ILIKE $1
          OR r.remarks ILIKE $1
          OR r.vendor_name ILIKE $1
          OR r.purchase_details_tally->'receiving_details'->>'voucherNumber' ILIKE $1
          OR r.purchase_details_tally->'receiving_details'->>'CRN' ILIKE $1
          OR r.purchase_details_tally->'receiving_details'->>'vendorName' ILIKE $1
          OR r.purchase_details_tally->'receiving_details'->>'itemName' ILIKE $1
          OR r.purchase_details_tally->'receiving_details'->>'supplierInvoiceNo' ILIKE $1
        )
      `;
      }

      // Date range (IST days) on the receipt time
      const dateCondition = dateRangeCondition(
        "r.material_received_actual_date",
        { from, to },
        values
      );
      const outerWhere = searchCondition
        ? `${searchCondition} ${dateCondition}`
        : dateCondition
          ? `WHERE TRUE ${dateCondition}`
          : "";

      const dataValues = [...values];
      dataValues.push(pageSize);
      const limitParam = dataValues.length;
      dataValues.push(offset);
      const offsetParam = dataValues.length;

      const receivedEntriesCte = `
      WITH received_entries AS (
        SELECT
          m.id,
          m.id AS receiving_id,
          m.purchase_id,
          m.rate,
          m.status,
          m.dispatched_quantity,
          m.material_received_qty_mt,
          m.balance,
          m.material_received_planned_date,
          m.material_received_actual_date,
          m.geo_tagged_images,
          m.geo_tagged_images->'dispatch_info' AS dispatch_info,
          m.documents,
          m.invoice_no,
          m.purchase_details_tally,
          m.quality_information,
          m.created_at,

          -- Purchase Order Information
          p.id AS po_id,
          p.purchase_type,
          p.material,
          p.purity,
          p.quantity AS po_quantity,
          p.rate AS po_rate,
          p.purchased_by,
          p.remarks,
          p.order_status,
          to_char(p.material_receive_date, 'YYYY-MM-DD') AS material_receive_date, p.created_at AS po_created_at,
          p.payment_terms,
          p.accounts_info,

          -- Vendor Information
          COALESCE(vd.vendor_name, 'N/A') AS vendor_name,
          vd.id AS vendor_id

        FROM public.material_received_information m
        JOIN public.purchases p ON m.purchase_id = p.id
        LEFT JOIN public.vendors_data vd ON p.vendor_id = vd.id
        WHERE m.material_received_actual_date IS NOT NULL
      )
`;

      const query = `
      ${receivedEntriesCte}

      SELECT
        r.*,
        COUNT(*) OVER()::INTEGER AS total_items
      FROM received_entries r
      ${outerWhere}
      ORDER BY
        r.material_received_actual_date DESC,
        r.id DESC
      LIMIT $${limitParam}
      OFFSET $${offsetParam}
    `;

      const dataResult = await pool.query(query, dataValues);

      const totalItems = dataResult.rows.length > 0 ? dataResult.rows[0].total_items : 0;
      const rows = dataResult.rows.map(({ total_items, ...rest }) => rest);

      // Card totals over the same filtered set (all pages). Late = received after the planned
      // date (the PO's date for consignments, the chosen date for replacements).
      const summaryResult = await pool.query(
        `
      ${receivedEntriesCte}
      SELECT
        COUNT(*) AS receipts,
        COALESCE(SUM(r.material_received_qty_mt), 0) AS received_mt,
        COUNT(*) FILTER (
          WHERE ${istDate("r.material_received_actual_date")} > (CASE
            WHEN r.status = 'Replacement' THEN ${istDate("r.material_received_planned_date")}
            ELSE COALESCE(r.material_receive_date::date, ${istDate("r.material_received_planned_date")})
          END)
        ) AS late
      FROM received_entries r
      ${outerWhere}
    `,
        values
      );

      return { rows, totalItems, summary: toSummary(summaryResult.rows[0]) };
    } catch (err) {
      console.error("Error in getReceivingHistoryData service:", err.message);
      throw err;
    }
  };

  // Replacement orders - save one section: dispatch_info into geo_tagged_images (same shape as a
  // normal dispatch), inhouse_replacement_info into replacement_material_information.
  // Status, quantities and other columns stay untouched.
  addReplacementMaterialEntry = async ({ receivingId, section, payload, user }) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Lock the row so two saves on the same replacement can't overwrite each other
      const { rows } = await client.query(
        `
        SELECT
          id,
          purchase_id,
          status,
          material_received_qty_mt,
          geo_tagged_images,
          replacement_material_information
        FROM public.material_received_information
        WHERE id = $1
        FOR UPDATE
      `,
        [receivingId]
      );

      const row = rows[0];
      if (!row) {
        throw new NotFoundError(`Replacement entry #${receivingId} not found`);
      }
      if (String(row.status || "").toLowerCase() !== "replacement") {
        throw new BadRequestError(`Entry #${receivingId} is not a replacement order`);
      }

      // One receipt per vendor invoice number per financial year (this row's own number may be re-saved)
      if (section === "dispatch_info") {
        await assertInvoiceUniqueForVendorFY(client, {
          purchaseId: row.purchase_id,
          invoiceNo: payload.invoice_number,
          excludeId: row.id,
        });
      }

      const existing =
        row.replacement_material_information &&
        typeof row.replacement_material_information === "object"
          ? row.replacement_material_information
          : {};

      // The planned date is not stored in the sections: it lives on the row
      // (material_received_planned_date, chosen at quality inspection).
      const now = new Date();
      const sectionData = {
        ...payload,
        submitted_by: user?.id ?? null,
        submitted_by_name: user?.username ?? null,
        submitted_at: now.toISOString(),
      };

      // In-house receipt time (timestamp with timezone): today -> exact submission time,
      // an earlier date -> 09:30 IST of that day. It fills the row's receipt column like a
      // normal consignment (Replacement Receive TAT and Quality Check TAT read it) and the
      // JSON keeps the same value; the date the user picked stays in *_input.
      const receivedAt =
        section === "inhouse_replacement_info"
          ? toReceivedAt(payload.material_receive_date_actual, now)
          : null;

      if (section === "inhouse_replacement_info") {
        sectionData.material_receive_date_actual_input = payload.material_receive_date_actual;
        sectionData.material_receive_date_actual = receivedAt;

        // Dispatch lives in geo_tagged_images; older rows kept it in replacement_material_information
        if (!row.geo_tagged_images?.dispatch_info && !existing.dispatch_info) {
          throw new BadRequestError(
            "Save the Vendor Dispatch information before In-house Receiving"
          );
        }

        // Balance = replacement quantity - received quantity (never below 0)
        const replacementQty = parseFloat(row.material_received_qty_mt) || 0;
        const balance = Math.max(0, replacementQty - (payload.material_received_qty || 0));
        sectionData.balance = Number(balance.toFixed(2));
      }

      // Vendor dispatch goes to geo_tagged_images.dispatch_info, the same place as a normal
      // dispatch (any older copy in replacement_material_information is dropped), and its
      // invoice number to the invoice_no column like a normal dispatch: Tally purchase vouchers
      // and CN/DN notes are matched to a receipt by that column. In-house receiving stays in
      // replacement_material_information.
      const updateQuery =
        section === "dispatch_info"
          ? `
        UPDATE public.material_received_information
        SET geo_tagged_images =
              COALESCE(geo_tagged_images, '{}'::jsonb) || jsonb_build_object('dispatch_info', $2::jsonb),
            replacement_material_information =
              NULLIF(COALESCE(replacement_material_information, '{}'::jsonb) - 'dispatch_info', '{}'::jsonb),
            invoice_no = COALESCE(NULLIF(BTRIM($3::text), ''), invoice_no)
        WHERE id = $1
        RETURNING *
      `
          : `
        UPDATE public.material_received_information
        SET replacement_material_information =
            COALESCE(replacement_material_information, '{}'::jsonb)
            || jsonb_build_object('inhouse_replacement_info', $2::jsonb),
            material_received_actual_date = COALESCE($3::timestamptz, material_received_actual_date)
        WHERE id = $1
        RETURNING *
      `;
      const updateValues =
        section === "dispatch_info"
          ? [receivingId, JSON.stringify(sectionData), payload.invoice_number ?? null]
          : [receivingId, JSON.stringify(sectionData), receivedAt];

      const { rows: updatedRows } = await client.query(updateQuery, updateValues);

      await client.query("COMMIT");

      const updated = updatedRows[0];
      if (section === "inhouse_replacement_info") {
        this.notifyPurchaseCnDnIfRequired(updated.id);
      }
      return { ...updated, receiving_id: updated.id };
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("Error in addReplacementMaterialEntry service:", err.message);
      throw err;
    } finally {
      client.release();
    }
  };

  // ---------- Purchase CN/DN (Accounts: SoGenerationExecutiveDashboard) ----------
  // Rules in utils/helpers/purchaseCnDn.js: more received than dispatched -> Credit Note,
  // less -> Debit Note, due by the end of the month of receipt; done when Tally sends the note.

  /** Tells every Accounts "Sale Order Executive" that a receipt needs a CN/DN. Never throws. */
  notifyPurchaseCnDnIfRequired = async (receivingId) => {
    try {
      const c = cnDnSql("m");
      const { rows } = await pool.query(
        `SELECT m.id, m.purchase_id, vd.vendor_name,
           ${c.dispatchedMt} AS dispatched_mt, ${c.receivedMt} AS received_mt,
           ${c.differenceMt} AS difference_mt, ${c.expectedType} AS expected_type,
           ${c.dueDate}::text AS due_date
         FROM public.material_received_information m
         LEFT JOIN public.purchases p ON p.id = m.purchase_id
         LEFT JOIN public.vendors_data vd ON vd.id = p.vendor_id
         WHERE m.id = $1 AND ${c.isPending}`,
        [receivingId]
      );
      const row = rows[0];
      if (!row) return;

      const { rows: users } = await pool.query(
        `SELECT id FROM public.users WHERE role = 'Sale Order Executive' AND department = 'Accounts'`
      );
      if (users.length === 0) {
        console.log(`Purchase CN/DN for MR #${row.id}: no Accounts Sale Order Executive to notify`);
        return;
      }

      const mt = (n) => Number(n).toFixed(2);
      const difference = Number(row.difference_mt);
      const dueLabel = new Date(`${row.due_date}T00:00:00Z`).toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      });
      const message =
        `Create ${row.expected_type === "CN" ? "Credit" : "Debit"} Note for MR #${row.id} ` +
        `(PO #${row.purchase_id}${row.vendor_name ? `, ${row.vendor_name}` : ""}): ` +
        `dispatched ${mt(row.dispatched_mt)} MT, received ${mt(row.received_mt)} MT ` +
        `(${difference > 0 ? "+" : ""}${mt(difference)} MT). Due by ${dueLabel}.`;

      await Promise.all(
        users.map(async ({ id }) => {
          const notif = await createNotification(id, message, "purchase_cn_dn_required");
          emitToUser(id, "new_notification", notif);
        })
      );
    } catch (error) {
      console.log("error while sending purchase CN/DN notification: ", error);
    }
  };

  /**
   * Purchase CN/DN lists. Pending: a note is due and Tally has not sent it (date range on the
   * receipt date). History: Tally has sent a note (date range on the note's date).
   */
  listPurchaseCnDn = async ({ history, page = 1, pageSize = 10, search = "", from = null, to = null }) => {
    const c = cnDnSql("m");
    const values = [];
    let searchCondition = "";
    if (search && search.trim() !== "") {
      values.push(`%${search.trim()}%`);
      searchCondition = `
        AND (
          m.id::text ILIKE $1
          OR m.purchase_id::text ILIKE $1
          OR vd.vendor_name ILIKE $1
          OR p.material ILIKE $1
          OR m.invoice_no::text ILIKE $1
          OR ${c.noteDetails}->>'credit_debit_note_number' ILIKE $1
        )`;
    }
    const dateCondition = dateRangeCondition(
      history ? c.issuedAt : "m.material_received_actual_date",
      { from, to },
      values
    );

    const fromSql = `
      FROM public.material_received_information m
      LEFT JOIN public.purchases p ON p.id = m.purchase_id
      LEFT JOIN public.vendors_data vd ON vd.id = p.vendor_id
      WHERE ${history ? `${c.isIssued} AND ${c.expectedType} IS NOT NULL` : c.isPending}
        ${searchCondition}
        ${dateCondition}`;

    // Days the note came after the month-end due date (0 when on time)
    const lateDays = `GREATEST(0, ${istDate(c.issuedAt)} - ${c.dueDate})`;
    const summarySql = history
      ? `SELECT COUNT(*) AS total,
           COUNT(*) FILTER (WHERE ${c.noteType} = 'CN') AS credit_notes,
           COUNT(*) FILTER (WHERE ${c.noteType} = 'DN') AS debit_notes,
           COUNT(*) FILTER (WHERE ${lateDays} > 0) AS late,
           COUNT(*) FILTER (WHERE ${c.expectedType} IS NOT NULL AND ${c.expectedType} <> ${c.noteType}) AS mismatched
         ${fromSql}`
      : `SELECT COUNT(*) AS total,
           COUNT(*) FILTER (WHERE ${c.expectedType} = 'CN') AS cn_due,
           COUNT(*) FILTER (WHERE ${c.expectedType} = 'DN') AS dn_due,
           COUNT(*) FILTER (WHERE ${c.isOverdue}) AS overdue,
           COALESCE(SUM(ABS(${c.differenceMt})), 0) AS difference_mt
         ${fromSql}`;

    const offset = (page - 1) * pageSize;
    const listSql = `
      SELECT
        m.id,
        m.id AS receiving_id,
        m.purchase_id,
        m.status,
        m.invoice_no,
        m.material_received_actual_date AS received_at,
        vd.vendor_name,
        p.vendor_id,
        p.material,
        p.purity,
        p.purchase_type,
        p.rate,
        ${c.dispatchedMt} AS dispatched_mt,
        ${c.receivedMt} AS received_mt,
        ${c.differenceMt} AS difference_mt,
        ${c.expectedType} AS expected_type,
        ${c.dueDate}::text AS due_date,
        ${c.isOverdue} AS is_overdue,
        ${c.noteType} AS note_type,
        ${c.noteDetails} AS note_details,
        ${c.noteUrl} AS note_url,
        ${c.issuedAt} AS issued_at,
        ${history ? lateDays : "NULL::int"} AS late_days
      ${fromSql}
      ORDER BY ${
        history
          ? `${c.issuedAt} DESC NULLS LAST, m.id DESC`
          : `${c.dueDate} ASC, m.material_received_actual_date ASC, m.id ASC`
      }
      LIMIT $${values.length + 1} OFFSET $${values.length + 2}`;

    const [summaryRes, listRes] = await Promise.all([
      pool.query(summarySql, values),
      pool.query(listSql, [...values, pageSize, offset]),
    ]);
    const summary = toSummary(summaryRes.rows[0]);
    return {
      data: listRes.rows,
      summary,
      totalItems: summary.total,
      totalPages: Math.ceil(summary.total / pageSize),
    };
  };

  getPurchaseCnDnPending = (options = {}) => this.listPurchaseCnDn({ ...options, history: false });

  getPurchaseCnDnHistory = (options = {}) => this.listPurchaseCnDn({ ...options, history: true });
}

export default new PurchaseService();
