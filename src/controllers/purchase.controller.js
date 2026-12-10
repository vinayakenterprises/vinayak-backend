import purchaseService from "../services/purchase.service.js";
import { HTTP_STATUS } from "../utils/constants.js";
import uploadFileToS3 from "../utils/helpers/uploadSOToS3.js";
import { uploadDispatchProofs, validateDispatchProofFiles } from "../utils/helpers/dispatchProofs.js";
import { readDateRange } from "../utils/helpers/purchaseFilters.js";

// Optional paging for list endpoints that used to return everything: null page = full list
const readOptionalPaging = (req) => {
  const raw = req.body?.page ?? req.query?.page;
  if (raw === undefined || raw === null || raw === "") return { page: null, pageSize: 10 };
  const page = Math.max(1, parseInt(raw, 10) || 1);
  const pageSize = Math.max(
    1,
    Math.min(100, parseInt(req.body?.pageSize ?? req.query?.pageSize, 10) || 10)
  );
  return { page, pageSize };
};

const toPaginationMeta = (page, pageSize, totalItems) => ({
  page,
  pageSize,
  totalItems,
  totalPages: Math.ceil(totalItems / pageSize),
  hasNextPage: page * pageSize < totalItems,
  hasPreviousPage: page > 1,
});

class PurchaseController {
  // GET: Fetch vendors
  getVendorsData = async (req, res, next) => {
    try {
      const vendorsData = await purchaseService.getVendorsData();
      return res.status(200).json({ success: true, data: vendorsData });
    } catch (err) {
      next(err);
    }
  };

  // POST: Create purchase entry
  createPurchase = async (req, res, next) => {
    try {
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
      } = req.body;

      // Basic validation
      if (!vendor_id) {
        return res.status(400).json({ success: false, message: "Vendor is required." });
      }
      if (!material || !material.trim()) {
        return res.status(400).json({ success: false, message: "Material is required." });
      }
      if (!quantity || isNaN(quantity) || Number(quantity) <= 0) {
        return res.status(400).json({ success: false, message: "Valid quantity is required." });
      }
      if (!rate || isNaN(rate) || Number(rate) <= 0) {
        return res.status(400).json({ success: false, message: "Valid rate is required." });
      }

      const createdPurchase = await purchaseService.createPurchase({
        purchase_type: purchase_type || null,
        vendor_id: parseInt(vendor_id, 10),
        material: material.trim(),
        purity: purity ? String(purity).trim() : null,
        quantity: parseFloat(quantity),
        rate: parseFloat(rate),
        material_receive_date: material_receive_date || null,
        payment_terms:
          payment_terms !== undefined && payment_terms !== "" ? parseInt(payment_terms, 10) : null,
        purchased_by: purchased_by || req.user?.username || null,
        remarks: remarks ? remarks.trim() : null,
      });

      return res.status(201).json({
        success: true,
        message: "Purchase record created successfully.",
        data: createdPurchase,
      });
    } catch (err) {
      next(err);
    }
  };

  // GET: Fetch all purchases
  getPurchases = async (req, res, next) => {
    try {
      const { page, pageSize } = readOptionalPaging(req);
      const search = String(req.body?.search ?? req.query?.search ?? "").trim();
      const type = String(req.body?.type ?? req.query?.type ?? "").trim();
      const { from, to } = readDateRange(req);

      const result = await purchaseService.getPurchases({ page, pageSize, search, type, from, to });
      if (page === null) return res.status(200).json({ success: true, data: result });

      return res.status(200).json({
        success: true,
        data: result.rows,
        summary: result.summary,
        pagination: toPaginationMeta(page, pageSize, result.totalItems),
      });
    } catch (err) {
      next(err);
    }
  };

  getPOCreationRequests = async (req, res, next) => {
    try {
      const poCreationRequests = await purchaseService.getPOCreationRequests();
      return res.status(200).json({ success: true, data: poCreationRequests });
    } catch (err) {
      next(err);
    }
  };

  completePOCreationFromTally = async (req, res, next) => {
    try {
      // Support either flat multipart fields or a JSON-stringified `po_data` field
      let payload = { ...req.body };
      if (typeof req.body.po_data === "string") {
        const parsedPoData = JSON.parse(req.body.po_data);
        const { po_data, ...rest } = payload;
        payload = { ...rest, ...parsedPoData };
      }

      const result = await purchaseService.completePOCreationFromTally(payload, req.file);

      return res.status(result.statusCode || HTTP_STATUS.OK).json(result);
    } catch (err) {
      next(err);
    }
  };

  receiveMaterialReceiptsFromTally = async (req, res, next) => {
    try {
      // console.log("Material receipts received from Tally:", JSON.stringify(req.body, null, 2));

      const { purchaseVouchers } = req.body || {};
      if (!Array.isArray(purchaseVouchers) || purchaseVouchers.length !== 1) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "purchaseVouchers must contain exactly one voucher.",
        });
      }

      const savedReceipt = await purchaseService.receiveMaterialReceiptsFromTally(
        purchaseVouchers[0]
      );

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        message: "Material receipt data saved successfully.",
        data: savedReceipt,
      });
    } catch (err) {
      next(err);
    }
  };

  receivePurchaseCreditDebitNoteFromTally = async (req, res, next) => {
    try {
      const {
        document_type,
        credit_debit_note_number,
        credit_debit_note_amount,
        credit_debit_note_quantity,
        original_invoice_number,
        buyer_name,
      } = req.body || {};
      const pdfFile = req.files?.["pdf-file"]?.[0];

      console.log("Purchase CN/DN details received from Tally:", {
        ...req.body,
        pdfFile: pdfFile
          ? {
              originalname: pdfFile.originalname,
              mimetype: pdfFile.mimetype,
              size: pdfFile.size,
            }
          : null,
      });

      if (
        !document_type ||
        !credit_debit_note_number ||
        !credit_debit_note_amount ||
        !credit_debit_note_quantity ||
        !original_invoice_number ||
        !buyer_name
      ) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "fail",
          message:
            "Invalid payload: document_type, credit_debit_note_number, credit_debit_note_amount, credit_debit_note_quantity, original_invoice_number, and buyer_name are required.",
        });
      }

      if (!pdfFile) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "fail",
          message: "PDF file is required.",
        });
      }

      const result = await purchaseService.receivePurchaseCreditDebitNoteFromTally({
        documentType: document_type,
        creditDebitNoteNumber: credit_debit_note_number,
        creditDebitNoteAmount: credit_debit_note_amount,
        creditDebitNoteQuantity: credit_debit_note_quantity,
        originalInvoiceNumber: original_invoice_number,
        buyerName: buyer_name,
        pdfFile,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        message: "Purchase credit/debit note details saved successfully.",
        data: result,
      });
    } catch (err) {
      next(err);
    }
  };

  getCompletePOCreationFromTallyData = async (req, res, next) => {
    try {
      const page = parseInt(req.body.page || req.query.page, 10) || 1;
      const pageSize = parseInt(req.body.pageSize || req.query.pageSize, 10) || 10;
      const search = (req.body.search || req.query.search || "").trim();

      const { rows, totalItems } = await purchaseService.getCompletePOCreationFromTallyData({
        page,
        pageSize,
        search,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: rows,
        pagination: {
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize) || 1,
          currentPage: page,
          pageSize,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  getDEOAssignedWorkData = async (req, res, next) => {
    try {
      const page = Math.max(1, parseInt(req.body.page || req.query.page, 10) || 1);

      const pageSize = Math.max(
        1,
        Math.min(100, parseInt(req.body.pageSize || req.query.pageSize, 10) || 10)
      );

      const search = (req.body.search || req.query.search || "").trim();

      const { from, to } = readDateRange(req);

      const { rows, totalItems, summary } = await purchaseService.getDEOAssignedWorkData({
        page,
        pageSize,
        search,
        from,
        to,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: rows,
        summary,
        pagination: {
          page,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
          hasNextPage: page * pageSize < totalItems,
          hasPreviousPage: page > 1,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  getDEOWorkHistoryData = async (req, res, next) => {
    try {
      const page = Math.max(1, parseInt(req.body.page || req.query.page, 10) || 1);

      const pageSize = Math.max(
        1,
        Math.min(100, parseInt(req.body.pageSize || req.query.pageSize, 10) || 10)
      );

      const search = (req.body.search || req.query.search || "").trim();

      const { from, to } = readDateRange(req);

      const { rows, totalItems, summary } = await purchaseService.getDEOWorkHistoryData({
        page,
        pageSize,
        search,
        from,
        to,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: rows,
        summary,
        pagination: {
          page,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
          hasNextPage: page * pageSize < totalItems,
          hasPreviousPage: page > 1,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  // Purchase CN/DN lists for Accounts (pending notes, and notes Tally has sent)
  listPurchaseCnDn = (history) => async (req, res, next) => {
    try {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const pageSize = Math.max(1, Math.min(100, parseInt(req.query.pageSize, 10) || 10));
      const search = String(req.query.search || "").trim();
      const { from, to } = readDateRange(req);

      const result = await (history
        ? purchaseService.getPurchaseCnDnHistory({ page, pageSize, search, from, to })
        : purchaseService.getPurchaseCnDnPending({ page, pageSize, search, from, to }));

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: result.data,
        summary: result.summary,
        pagination: {
          page,
          pageSize,
          totalItems: result.totalItems,
          totalPages: result.totalPages,
          hasNextPage: page * pageSize < result.totalItems,
          hasPrevPage: page > 1,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  getPurchaseCnDnPending = this.listPurchaseCnDn(false);

  getPurchaseCnDnHistory = this.listPurchaseCnDn(true);

  getDEOQualityConfirmationData = async (req, res, next) => {
    try {
      const page = Math.max(1, parseInt(req.body.page || req.query.page, 10) || 1);

      const pageSize = Math.max(
        1,
        Math.min(100, parseInt(req.body.pageSize || req.query.pageSize, 10) || 10)
      );

      const search = (req.body.search || req.query.search || "").trim();

      const { from, to } = readDateRange(req);

      const { rows, totalItems, summary } = await purchaseService.getDEOQualityConfirmationData({
        page,
        pageSize,
        search,
        from,
        to,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: rows,
        summary,
        pagination: {
          page,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
          hasNextPage: page * pageSize < totalItems,
          hasPreviousPage: page > 1,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  getDEOPendingQualityConfirmationData = async (req, res, next) => {
    try {
      const page = Math.max(1, parseInt(req.body.page || req.query.page, 10) || 1);

      const pageSize = Math.max(
        1,
        Math.min(100, parseInt(req.body.pageSize || req.query.pageSize, 10) || 10)
      );

      const search = (req.body.search || req.query.search || "").trim();

      const { from, to } = readDateRange(req);

      const { rows, totalItems, summary } = await purchaseService.getDEOPendingQualityConfirmationData({
        page,
        pageSize,
        search,
        from,
        to,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: rows,
        summary,
        pagination: {
          page,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
          hasNextPage: page * pageSize < totalItems,
          hasPreviousPage: page > 1,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  /**
   * Add a new material receiving entry to public.material_received_information
   */

  /**
   * Submit Quality Inspection for a material receiving entry
   */
  submitQualityInspection = async (req, res, next) => {
    try {
      const receivingId = parseInt(req.body.receiving_id || req.body.id, 10);
      const purchaseId = parseInt(req.body.purchase_id, 10);

      if (!receivingId) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "receiving_id is required",
        });
      }

      const {
        status,
        purity_received,
        order_cancel,
        replacement_raised,
        replacement_type,
        replaced_quantity_mt,
        replacement_planned_date,
      } = req.body;

      if (!status || !["Okay", "Not Okay"].includes(status)) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Valid status ('Okay' or 'Not Okay') is required",
        });
      }

      const isReplacementRequested =
        status === "Not Okay" &&
        (replacement_raised === true ||
          replacement_raised === "true" ||
          replacement_raised === 1 ||
          replacement_raised === "1");

      // Replacement planned date is chosen by the Coordinator at inspection: an IST
      // calendar date (YYYY-MM-DD) that is today or later.
      let replacementPlannedDate = null;
      if (isReplacementRequested) {
        const value = String(replacement_planned_date || "").trim();
        // Real calendar date only (rejects e.g. 2026-02-31, which Date would roll over)
        const parsed = new Date(`${value}T00:00:00Z`);
        const isValidDate =
          /^\d{4}-\d{2}-\d{2}$/.test(value) &&
          !Number.isNaN(parsed.getTime()) &&
          parsed.toISOString().slice(0, 10) === value;

        if (!value || !isValidDate) {
          return res.status(HTTP_STATUS.BAD_REQUEST).json({
            status: "error",
            message: "Replacement planned date is required (YYYY-MM-DD)",
          });
        }

        const todayIst = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        if (value < todayIst) {
          return res.status(HTTP_STATUS.BAD_REQUEST).json({
            status: "error",
            message: "Replacement planned date cannot be in the past",
          });
        }

        replacementPlannedDate = value;
      }

      let quality_report_pdf = null;
      if (req.file) {
        const companyName = process.env.COMPANY_NAME || "Vinayak Enterprises";
        quality_report_pdf = await uploadFileToS3(
          req.file,
          `${companyName}/purchase-orders/${purchaseId || receivingId}/quality-reports`
        );
      }

      let not_okay_details = null;
      if (status === "Not Okay") {
        const isReplacementRaised =
          replacement_raised === true ||
          replacement_raised === "true" ||
          replacement_raised === 1 ||
          replacement_raised === "1";

        not_okay_details = {
          order_cancel:
            order_cancel === true ||
            order_cancel === "true" ||
            order_cancel === 1 ||
            order_cancel === "1",
          replacement_raised: isReplacementRaised,
          replacement_raised_at: isReplacementRaised ? new Date().toISOString() : null,
          replacement_type: isReplacementRaised ? replacement_type || "Partial" : null,
          replaced_quantity_mt:
            isReplacementRaised && replaced_quantity_mt !== undefined && replaced_quantity_mt !== ""
              ? parseFloat(replaced_quantity_mt)
              : null,
          replacement_planned_date: isReplacementRaised ? replacementPlannedDate : null,
        };
      }

      const updatedRecord = await purchaseService.submitQualityInspection({
        receivingId,
        purchaseId,
        status,
        purity_received,
        quality_report_pdf,
        not_okay_details,
        user: req.user,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        message: "Quality inspection submitted successfully",
        data: updatedRecord,
      });
    } catch (err) {
      next(err);
    }
  };

  // getReplacementMaterialData = async (req, res, next) => {
  //   try {
  //     const data = await purchaseService.getReplacementMaterialData(req.body);
  //     return res.status(HTTP_STATUS.OK).json({
  //       status: "success",
  //       data: data,
  //     });
  //   } catch (err) {
  //     next(err);
  //   }
  // };

  getDEOReplacementOrders = async (req, res, next) => {
    try {
      const { page, pageSize } = readOptionalPaging(req);
      const search = String(req.body?.search ?? req.query?.search ?? "").trim();
      const { from, to } = readDateRange(req);

      const result = await purchaseService.getDEOReplacementOrders({ page, pageSize, search, from, to });
      if (page === null) return res.status(HTTP_STATUS.OK).json({ status: "success", data: result });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: result.rows,
        summary: result.summary,
        pagination: toPaginationMeta(page, pageSize, result.totalItems),
      });
    } catch (err) {
      next(err);
    }
  };

  getDEOReplacementOrderHistory = async (req, res, next) => {
    try {
      const { page, pageSize } = readOptionalPaging(req);
      const search = String(req.body?.search ?? req.query?.search ?? "").trim();
      const { from, to } = readDateRange(req);

      const result = await purchaseService.getDEOReplacementOrderHistory({ page, pageSize, search, from, to });
      if (page === null) return res.status(HTTP_STATUS.OK).json({ status: "success", data: result });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: result.rows,
        summary: result.summary,
        pagination: toPaginationMeta(page, pageSize, result.totalItems),
      });
    } catch (err) {
      next(err);
    }
  };

  getQualityOkayMaterialReceipts = async (req, res, next) => {
    try {
      const page = Math.max(1, parseInt(req.body.page || req.query.page, 10) || 1);
      const pageSize = Math.min(
        100,
        Math.max(1, parseInt(req.body.pageSize || req.query.pageSize, 10) || 10)
      );
      const search = (req.body.search || req.query.search || "").trim();
      // Tab: collected receipts, else uncollected (default)
      const collectedFlag = req.body.collected ?? req.query.collected;
      const collected = collectedFlag === true || collectedFlag === "true";

      const { rows, totalItems, tabCounts, summary } =
        await purchaseService.getQualityOkayMaterialReceipts({
          page,
          pageSize,
          search,
          collected,
        });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: rows,
        summary,
        tab_counts: tabCounts,
        pagination: {
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize) || 1,
          currentPage: page,
          pageSize,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  updateMaterialReceiptTds = async (req, res, next) => {
    try {
      const id = parseInt(req.params.id, 10);
      const tds = Number(req.body.tds);

      if (!id || Number.isNaN(id)) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Valid material receipt ID is required.",
        });
      }

      if (req.body.tds === undefined || req.body.tds === null || Number.isNaN(tds) || tds < 0) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "TDS must be a valid non-negative number.",
        });
      }

      const updated = await purchaseService.updateMaterialReceiptTds({
        id,
        tds: Number(tds.toFixed(2)),
        user: req.user,
      });

      if (!updated) {
        return res.status(HTTP_STATUS.NOT_FOUND).json({
          status: "error",
          message: "Material receipt not found.",
        });
      }

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: updated,
      });
    } catch (err) {
      next(err);
    }
  };

  addMaterialReceiptPayment = async (req, res, next) => {
    try {
      const id = parseInt(req.params.id, 10);
      const amount = Number(req.body.amount);

      if (!id || Number.isNaN(id)) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Valid material receipt ID is required.",
        });
      }

      if (Number.isNaN(amount) || amount <= 0) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Payment amount must be greater than 0.",
        });
      }

      const paymentEntry = {
        amount: Number(amount.toFixed(2)),
        paid_at: new Date().toISOString(),
        added_by: req.user?.username || req.user?.email_id || null,
      };

      const updated = await purchaseService.addMaterialReceiptPayment({
        id,
        paymentEntry,
        user: req.user,
      });

      if (!updated) {
        return res.status(HTTP_STATUS.NOT_FOUND).json({
          status: "error",
          message: "Material receipt not found.",
        });
      }

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: updated,
      });
    } catch (err) {
      next(err);
    }
  };

  setMaterialReceiptCollection = async (req, res, next) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isSafeInteger(id) || id <= 0) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Valid material receipt ID is required.",
        });
      }
      const { collected } = req.body;
      if (typeof collected !== "boolean") {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "collected must be true or false.",
        });
      }
      const data = await purchaseService.setMaterialReceiptCollection({
        id,
        collected,
        remarks: req.body.remarks,
        user: req.user,
      });
      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        message: collected ? `MR #${id} marked collected` : `MR #${id} moved back to Uncollected`,
        data,
      });
    } catch (err) {
      next(err);
    }
  };

  updateMaterialReceiptRemarks = async (req, res, next) => {
    try {
      const id = parseInt(req.params.id, 10);

      if (!id || Number.isNaN(id)) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Valid material receipt ID is required.",
        });
      }

      const remarks = typeof req.body.remarks === "string" ? req.body.remarks.trim() : "";

      const updated = await purchaseService.updateMaterialReceiptRemarks({
        id,
        remarks: remarks || null,
      });

      if (!updated) {
        return res.status(HTTP_STATUS.NOT_FOUND).json({
          status: "error",
          message: "Material receipt not found.",
        });
      }

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: updated,
      });
    } catch (err) {
      next(err);
    }
  };

  // 1. Step 1 - Vendor Dispatch (Kanta Parchi, Invoice, E-way Bill, Bilty, Driver Photos,
  // Loading Photos, Invoice No, Rate, Dispatched Qty). Same proofs as a replacement dispatch.
  addVehicleDispatchEntry = async (req, res, next) => {
    try {
      const purchaseId = parseInt(req.body.purchase_id || req.body.id, 10);
      if (!purchaseId) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "purchase_id is required",
        });
      }

      const { material_receive_date_planned, dispatched_quantity, rate, invoice_number } = req.body;

      const trimmedInvoiceNumber = (invoice_number || "").trim();
      if (!trimmedInvoiceNumber) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Invoice number is required",
        });
      }

      const parsedDispatchedQty = parseFloat(dispatched_quantity);
      if (!Number.isFinite(parsedDispatchedQty) || parsedDispatchedQty <= 0) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Valid dispatched_quantity (> 0) is required",
        });
      }

      const parsedRate = parseFloat(rate);
      if (!Number.isFinite(parsedRate) || parsedRate < 0) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Valid rate (>= 0) is required",
        });
      }

      const files = req.files || {};
      const proofError = validateDispatchProofFiles(files);
      if (proofError) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: proofError,
        });
      }

      // Reject a duplicate invoice before uploading proofs (the save checks again in its transaction)
      await purchaseService.assertDispatchInvoiceAvailable({
        purchaseId,
        invoiceNo: trimmedInvoiceNumber,
      });

      const companyName = process.env.COMPANY_NAME || "default-company";
      const proofs = await uploadDispatchProofs(
        files,
        `${companyName}/purchase-orders/${purchaseId}/dispatch`
      );

      const updatedPurchase = await purchaseService.addVehicleDispatchEntry({
        purchaseId,
        proofs,
        material_receive_date_planned,
        dispatched_quantity: parsedDispatchedQty,
        rate: parsedRate,
        invoice_number: trimmedInvoiceNumber,
        user: req.user,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        message: "Vehicle dispatch entry added successfully",
        data: updatedPurchase,
      });
    } catch (err) {
      next(err);
    }
  };

  // 2. NEW: Fetch Dispatched Entries Pending Material Receiving
  getPendingReceivingData = async (req, res, next) => {
    try {
      const page = Math.max(1, parseInt(req.body.page || req.query.page, 10) || 1);
      const pageSize = Math.max(
        1,
        Math.min(100, parseInt(req.body.pageSize || req.query.pageSize, 10) || 10)
      );
      const search = (req.body.search || req.query.search || "").trim();

      const { from, to } = readDateRange(req);

      const { rows, totalItems, summary } = await purchaseService.getPendingReceivingData({
        page,
        pageSize,
        search,
        from,
        to,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: rows,
        summary,
        pagination: {
          page,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
          hasNextPage: page * pageSize < totalItems,
          hasPreviousPage: page > 1,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  // 3. UPDATED: Step 2 - Complete Material Receiving on an existing Dispatched row
  addMaterialReceiveEntry = async (req, res, next) => {
    try {
      const receivingId = parseInt(req.body.receiving_id || req.body.id, 10);
      const purchaseId = req.body.purchase_id ? parseInt(req.body.purchase_id, 10) : null;

      if (!receivingId) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "receiving_id is required",
        });
      }

      const {
        material_receive_date_planned,
        material_receive_date_actual,
        material_received_qty,
        rate,
        balance,
        status,
      } = req.body;

      const parsedQty = parseFloat(material_received_qty);
      if (!Number.isFinite(parsedQty) || parsedQty < 0) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Valid material_received_qty (>= 0) is required",
        });
      }

      const parsedRate = parseFloat(rate);
      if (!Number.isFinite(parsedRate) || parsedRate < 0) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Valid rate (>= 0) is required",
        });
      }

      const parsedBalance =
        balance !== undefined && balance !== null && balance !== "" ? parseFloat(balance) : 0;
      if (!Number.isFinite(parsedBalance)) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "Valid balance is required",
        });
      }

      // Receipt status only (the PO is closed separately by mark-po-complete); defaults to Complete
      if (status !== undefined && status !== "" && !["Partial", "Complete"].includes(status)) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "status must be 'Partial' or 'Complete'",
        });
      }

      const files = req.files || {};
      const inhouseKantaParchiFile = files.inhouse_kanta_parchi?.[0];
      const inhouseDriverLicenseFile = files.inhouse_driver_photo?.[0];
      const inhouseVehiclePhotoFiles = files.inhouse_vehicle_photos || [];
      const inhouseUnloadingPhotoFiles = files.inhouse_unloading_photos || [];

      if (
        !inhouseKantaParchiFile ||
        !inhouseDriverLicenseFile ||
        inhouseVehiclePhotoFiles.length === 0 ||
        inhouseUnloadingPhotoFiles.length === 0
      ) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message:
            "Inhouse Kanta Parchi, Vehicle Inhouse Photos, Driver License, and Unloading Photos are required",
        });
      }

      const companyName = process.env.COMPANY_NAME || "default-company";
      const poFolderId = purchaseId || `entry-${receivingId}`;

      const [
        inhouseKantaParchiUrl,
        inhouseDriverLicenseUrl,
        inhouseVehiclePhotoUrls,
        inhouseUnloadingPhotoUrls,
      ] = await Promise.all([
        uploadFileToS3(
          inhouseKantaParchiFile,
          `${companyName}/purchase-orders/${poFolderId}/deo/inhouse-kanta-parchi`
        ),
        uploadFileToS3(
          inhouseDriverLicenseFile,
          `${companyName}/purchase-orders/${poFolderId}/deo/inhouse-driver-license`
        ),
        Promise.all(
          inhouseVehiclePhotoFiles.map((file) =>
            uploadFileToS3(
              file,
              `${companyName}/purchase-orders/${poFolderId}/deo/inhouse-vehicle-photos`
            )
          )
        ),
        Promise.all(
          inhouseUnloadingPhotoFiles.map((file) =>
            uploadFileToS3(
              file,
              `${companyName}/purchase-orders/${poFolderId}/deo/inhouse-unloading-photos`
            )
          )
        ),
      ]);

      const receiving_proofs = {
        inhouse_kanta_parchi: inhouseKantaParchiUrl,
        inhouse_vehicle_photos: inhouseVehiclePhotoUrls,
        inhouse_driver_photo: inhouseDriverLicenseUrl,
        inhouse_unloading_photos: inhouseUnloadingPhotoUrls,
      };

      const updatedPurchase = await purchaseService.addMaterialReceiveEntry({
        receivingId,
        purchaseId,
        material_receive_date_planned,
        material_receive_date_actual,
        material_received_qty: parsedQty,
        rate: parsedRate,
        balance: parsedBalance,
        status,
        receiving_proofs,
        user: req.user,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        message: "Material receiving completed successfully",
        data: updatedPurchase,
      });
    } catch (err) {
      next(err);
    }
  };

  markPurchaseOrderComplete = async (req, res, next) => {
    try {
      const purchaseId = parseInt(req.body.purchase_id, 10);
      if (!Number.isSafeInteger(purchaseId) || purchaseId <= 0) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          status: "error",
          message: "purchase_id is required",
        });
      }
      const data = await purchaseService.markPurchaseOrderComplete({
        purchaseId,
        remarks: req.body.remarks,
        user: req.user,
      });
      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        message: `PO #${purchaseId} marked complete`,
        data,
      });
    } catch (err) {
      next(err);
    }
  };

  getReceivingHistoryData = async (req, res, next) => {
    try {
      const page = Math.max(1, parseInt(req.body.page || req.query.page, 10) || 1);
      const pageSize = Math.max(
        1,
        Math.min(100, parseInt(req.body.pageSize || req.query.pageSize, 10) || 10)
      );
      const search = (req.body.search || req.query.search || "").trim();
      const { from, to } = readDateRange(req);

      const { rows, totalItems, summary } = await purchaseService.getReceivingHistoryData({
        page,
        pageSize,
        search,
        from,
        to,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        data: rows,
        summary,
        pagination: {
          page,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
          hasNextPage: page * pageSize < totalItems,
          hasPreviousPage: page > 1,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  // 5. Replacement orders - save one section with its proofs uploaded to S3:
  // dispatch_info -> geo_tagged_images.dispatch_info (same proofs as a normal dispatch),
  // inhouse_replacement_info -> replacement_material_information.inhouse_replacement_info.
  // The JSON is always built here from validated fields; any client-sent
  // replacement_material_information is ignored so a stale copy can't overwrite saved data.
  addReplacementMaterialEntry = async (req, res, next) => {
    const badRequest = (message) =>
      res.status(HTTP_STATUS.BAD_REQUEST).json({ status: "error", message });

    try {
      const receivingId = parseInt(req.body.receiving_id || req.body.id, 10);
      if (!receivingId) {
        return badRequest("receiving_id is required");
      }

      const section = req.body.section;
      if (!["dispatch_info", "inhouse_replacement_info"].includes(section)) {
        return badRequest("section must be 'dispatch_info' or 'inhouse_replacement_info'");
      }

      const parsedRate = parseFloat(req.body.rate);
      if (!Number.isFinite(parsedRate) || parsedRate < 0) {
        return badRequest("Valid rate (>= 0) is required");
      }

      // Planned date is not taken from the request; the service reads it from the row.
      const files = req.files || {};
      const companyName = process.env.COMPANY_NAME || "default-company";
      const purchaseFolder = req.body.purchase_id
        ? parseInt(req.body.purchase_id, 10) || "unknown-po"
        : "unknown-po";
      const basePath = `${companyName}/purchase-orders/${purchaseFolder}/replacement/${receivingId}`;

      let payload;

      if (section === "dispatch_info") {
        const invoiceNumber = (req.body.invoice_number || "").trim();
        if (!invoiceNumber) {
          return badRequest("Invoice number is required");
        }

        const parsedDispatchedQty = parseFloat(req.body.dispatched_quantity);
        if (!Number.isFinite(parsedDispatchedQty) || parsedDispatchedQty <= 0) {
          return badRequest("Valid dispatched_quantity (> 0) is required");
        }

        const proofError = validateDispatchProofFiles(files);
        if (proofError) {
          return badRequest(proofError);
        }

        // Reject a duplicate invoice before uploading proofs (the save checks again in its transaction)
        await purchaseService.assertDispatchInvoiceAvailable({ receivingId, invoiceNo: invoiceNumber });

        const proofs = await uploadDispatchProofs(files, `${basePath}/dispatch`);

        payload = {
          invoice_number: invoiceNumber,
          dispatched_quantity: Number(parsedDispatchedQty.toFixed(2)),
          rate: parsedRate,
          proofs,
        };
      } else {
        const actualDate = req.body.material_receive_date_actual;
        if (!actualDate) {
          return badRequest("material_receive_date_actual is required");
        }

        const parsedReceivedQty = parseFloat(req.body.material_received_qty);
        if (!Number.isFinite(parsedReceivedQty) || parsedReceivedQty < 0) {
          return badRequest("Valid material_received_qty (>= 0) is required");
        }

        const status = req.body.status || "Complete";
        if (!["Partial", "Complete"].includes(status)) {
          return badRequest("status must be 'Partial' or 'Complete'");
        }

        const inhouseKantaParchiFile = files.inhouse_kanta_parchi?.[0];
        const inhouseDriverLicenseFile = files.inhouse_driver_photo?.[0];
        const vehiclePhotoFiles = files.inhouse_vehicle_photos || [];
        const unloadingPhotoFiles = files.inhouse_unloading_photos || [];

        if (
          !inhouseKantaParchiFile ||
          !inhouseDriverLicenseFile ||
          vehiclePhotoFiles.length === 0 ||
          unloadingPhotoFiles.length === 0
        ) {
          return badRequest(
            "Inhouse Kanta Parchi, Vehicle Inhouse Photos, Driver License, and Unloading Photos are required"
          );
        }

        const [kantaParchiUrl, driverLicenseUrl, vehiclePhotoUrls, unloadingPhotoUrls] =
          await Promise.all([
            uploadFileToS3(inhouseKantaParchiFile, `${basePath}/inhouse/kanta-parchi`),
            uploadFileToS3(inhouseDriverLicenseFile, `${basePath}/inhouse/driver-license`),
            Promise.all(
              vehiclePhotoFiles.map((file) =>
                uploadFileToS3(file, `${basePath}/inhouse/vehicle-photos`)
              )
            ),
            Promise.all(
              unloadingPhotoFiles.map((file) =>
                uploadFileToS3(file, `${basePath}/inhouse/unloading-photos`)
              )
            ),
          ]);

        // balance is calculated in the service against the replacement quantity
        payload = {
          material_receive_date_actual: actualDate,
          material_received_qty: Number(parsedReceivedQty.toFixed(2)),
          rate: parsedRate,
          status,
          proofs: {
            inhouse_kanta_parchi: kantaParchiUrl,
            inhouse_driver_license: driverLicenseUrl,
            inhouse_vehicle_photos: vehiclePhotoUrls,
            inhouse_unloading_photos: unloadingPhotoUrls,
          },
        };
      }

      const updatedRow = await purchaseService.addReplacementMaterialEntry({
        receivingId,
        section,
        payload,
        user: req.user,
      });

      return res.status(HTTP_STATUS.OK).json({
        status: "success",
        message:
          section === "dispatch_info"
            ? "Replacement dispatch info saved successfully"
            : "Replacement in-house receiving saved successfully",
        data: updatedRow,
      });
    } catch (err) {
      next(err);
    }
  };
}

export default new PurchaseController();
