import { Router } from "express";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import purchaseController from "../controllers/purchase.controller.js";
import purchaseAdminController from "../controllers/purchaseAdmin.controller.js";
import multer from "multer";
import { documentUpload } from "../middlewares/upload.middleware.js";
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

router.post(
  "/material-receipts/:id/remarks",
  authMiddleware,
  purchaseController.updateMaterialReceiptRemarks
);

// 1. NEW: Step 1 - Vehicle Dispatch from Vendor
router.post(
  "/add-vehicle-dispatch-entry",
  authMiddleware,
  upload.fields([
    { name: "kanta_parchi", maxCount: 1 },
    { name: "loaded_vehicle_image", maxCount: 1 },
    { name: "driver_photo", maxCount: 1 },
    { name: "client_invoice", maxCount: 1 },
  ]),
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

// 4. NEW: Step 2 list - Fetch Material Receiving History
router.post(
  "/ppc-receiving-history-data",
  authMiddleware,
  purchaseController.getReceivingHistoryData
);

// 5. Replacement orders - save Vendor Dispatch / In-house Receiving proofs into
// material_received_information.replacement_material_information (one section per call)
router.post(
  "/add-replacement-material-entry",
  authMiddleware,
  upload.fields([
    // section = dispatch_info
    { name: "client_invoice", maxCount: 1 },
    { name: "dispatch_kanta_parchi", maxCount: 1 },
    { name: "loaded_vehicle_image", maxCount: 1 },
    { name: "driver_photo", maxCount: 1 },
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
router.get("/admin/overview", ...adminOnly, purchaseAdminController.getOverview);
router.get("/admin/purchase-orders", ...adminOnly, purchaseAdminController.getPurchaseOrders);
router.get("/admin/material-receipts", ...adminOnly, purchaseAdminController.getMaterialReceipts);
router.get("/admin/replacements", ...adminOnly, purchaseAdminController.getReplacements);
router.get("/admin/tally-receipts", ...adminOnly, purchaseAdminController.getTallyReceipts);
router.get("/admin/vendor-performance", ...adminOnly, purchaseAdminController.getVendorPerformance);
router.get("/admin/tat-inputs", ...adminOnly, purchaseAdminController.getTatInputs);

export default router;
