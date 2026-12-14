import { Router } from "express";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import purchaseController from "../controllers/purchase.controller.js";
import purchaseAdminController, {
  ADMIN_ACCESS,
  PURCHASE_EXECUTIVE_ACCESS,
} from "../controllers/purchaseAdmin.controller.js";
import multer from "multer";
import { documentUpload } from "../middlewares/upload.middleware.js";
import { DISPATCH_PROOF_FIELDS } from "../utils/helpers/dispatchProofs.js";
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB limit
});

const router = Router();

// 1. Get all vendors list
router.get("/get-vendors-data", authMiddleware, purchaseController.getVendorsData);

// 2. Insert new purchase record
router.post("/create-purchase", authMiddleware, purchaseController.createPurchase);

// 3. Get all purchases with joined vendor names
router.get("/get-purchases", authMiddleware, purchaseController.getPurchases);

router.get("/get-po-creation-requests", authMiddleware, purchaseController.getPOCreationRequests);

router.post(
  "/complete-po-creation-from-tally",
  upload.single("po_pdf"),
  purchaseController.completePOCreationFromTally
);

router.post("/material-receipts-from-tally", purchaseController.receiveMaterialReceiptsFromTally);

router.post(
  "/get-credit-debit-note-from-tally",
  documentUpload,
  purchaseController.receivePurchaseCreditDebitNoteFromTally
);

router.post(
  "/completed-po-from-tally",
  authMiddleware,
  purchaseController.getCompletePOCreationFromTallyData
);

router.post("/deo-assigned-work-data", authMiddleware, purchaseController.getDEOAssignedWorkData);

router.post("/deo-work-history-data", authMiddleware, purchaseController.getDEOWorkHistoryData);

router.post(
  "/deo-pending-quality-confirmation-data",
  authMiddleware,
  purchaseController.getDEOPendingQualityConfirmationData
);

// quality confirmation history tab data
router.post(
  "/deo-quality-confirmation-data",
  authMiddleware,
  purchaseController.getDEOQualityConfirmationData
);

router.post(
  "/submit-quality-inspection",
  authMiddleware,
  upload.single("quality_report_pdf"),
  purchaseController.submitQualityInspection
);

// router.post(
//   "/get-replacement-material-data",
//   authMiddleware,
//   purchaseController.getReplacementMaterialData
// );

router.post("/deo-replacement-orders", authMiddleware, purchaseController.getDEOReplacementOrders);

router.post(
  "/deo-replacement-order-history",
  authMiddleware,
  purchaseController.getDEOReplacementOrderHistory
);

router.post(
  "/material-receipts/quality-okay",
  authMiddleware,
  purchaseController.getQualityOkayMaterialReceipts
);

router.post(
  "/material-receipts/:id/tds",
  authMiddleware,
  purchaseController.updateMaterialReceiptTds
);

router.post(
  "/material-receipts/:id/payment-history",
  authMiddleware,
  purchaseController.addMaterialReceiptPayment
);

// Purchase Summary: mark a receipt paid, or undo a manual paid mark
router.post(
  "/material-receipts/:id/paid",
  authMiddleware,
  purchaseController.setMaterialReceiptPaid
);

router.post(
  "/material-receipts/:id/remarks",
  authMiddleware,
  purchaseController.updateMaterialReceiptRemarks
);

// 1. NEW: Step 1 - Vehicle Dispatch from Vendor
router.post(
  "/add-vehicle-dispatch-entry",
  authMiddleware,
  upload.fields(DISPATCH_PROOF_FIELDS),
  purchaseController.addVehicleDispatchEntry
);

// 2. NEW: Step 2 list - Fetch Dispatched vehicles awaiting Material Receiving
router.post(
  "/ppc-pending-receiving-data",
  authMiddleware,
  purchaseController.getPendingReceivingData
);

// 3. UPDATED: Step 2 submit - Complete Material Receiving on an existing Dispatched row
router.post(
  "/add-material-receive-entry",
  authMiddleware,
  upload.fields([
    { name: "inhouse_kanta_parchi", maxCount: 1 },
    { name: "inhouse_vehicle_photos", maxCount: 10 },
    { name: "inhouse_driver_photo", maxCount: 1 },
    { name: "inhouse_unloading_photos", maxCount: 10 },
  ]),
  purchaseController.addMaterialReceiveEntry
);

// Close a PO by hand (a receipt never closes it): it moves from Assigned Work to Work History
router.post("/mark-po-complete", authMiddleware, purchaseController.markPurchaseOrderComplete);

// 4. NEW: Step 2 list - Fetch Material Receiving History
router.post(
  "/ppc-receiving-history-data",
  authMiddleware,
  purchaseController.getReceivingHistoryData
);

// 5. Replacement orders - save Vendor Dispatch / In-house Receiving proofs into
// material_received_information (one section per call): dispatch_info goes to
// geo_tagged_images.dispatch_info, inhouse_replacement_info to replacement_material_information
router.post(
  "/add-replacement-material-entry",
  authMiddleware,
  upload.fields([
    // section = dispatch_info (same proofs as a normal vendor dispatch)
    ...DISPATCH_PROOF_FIELDS,
    // section = inhouse_replacement_info
    { name: "inhouse_kanta_parchi", maxCount: 1 },
    { name: "inhouse_driver_photo", maxCount: 1 },
    { name: "inhouse_vehicle_photos", maxCount: 10 },
    { name: "inhouse_unloading_photos", maxCount: 10 },
  ]),
  purchaseController.addReplacementMaterialEntry
);

// Admin dashboard: read-only purchase reporting (Admin / MD only)
const adminOnly = [authMiddleware, purchaseAdminController.requireAdmin];
// Also the Purchase Executive: the Purchase Orders and Material Receiving tabs of their console
const adminOrPurchaseExecutive = [
  authMiddleware,
  purchaseAdminController.requireRoles(ADMIN_ACCESS, PURCHASE_EXECUTIVE_ACCESS),
];
router.get("/admin/overview", ...adminOnly, purchaseAdminController.getOverview);
router.get("/admin/filter-options", ...adminOrPurchaseExecutive, purchaseAdminController.getFilterOptions);
router.get("/admin/purchase-orders", ...adminOrPurchaseExecutive, purchaseAdminController.getPurchaseOrders);
router.get("/admin/material-receipts", ...adminOrPurchaseExecutive, purchaseAdminController.getMaterialReceipts);
router.get("/admin/replacements", ...adminOnly, purchaseAdminController.getReplacements);
router.get("/admin/tally-receipts", ...adminOnly, purchaseAdminController.getTallyReceipts);
router.get("/admin/vendor-performance", ...adminOnly, purchaseAdminController.getVendorPerformance);
router.get("/admin/tat-inputs", ...adminOnly, purchaseAdminController.getTatInputs);
router.get("/admin/documents", ...adminOrPurchaseExecutive, purchaseAdminController.getDocuments);

// Purchase CN/DN (Accounts dashboard): receipts whose received quantity differs from dispatched,
// and the documents popup opened from those tabs
router.get("/cn-dn-pending", authMiddleware, purchaseController.getPurchaseCnDnPending);
router.get("/cn-dn-history", authMiddleware, purchaseController.getPurchaseCnDnHistory);
router.get("/documents", authMiddleware, purchaseAdminController.getDocuments);

export default router;
