import { Router } from "express";
import o2dController from "../controllers/o2d.controller.js";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import { documentUpload, vehicleAndInvoiceUpload } from "../middlewares/upload.middleware.js";
import multer from "multer";
import hiddenRowsRoutes from "./hiddenRows.routes.js";
import manualEntriesRoutes from "./manualEntries.routes.js";

const storage = multer.memoryStorage();

export const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit per file
  },
});
const transportExecutiveUpload = upload.fields([
  { name: "all_bundles_image", maxCount: 1 },
  { name: "driver_and_vehicle_number_image", maxCount: 1 },
  { name: "driver_license_image", maxCount: 1 },
  { name: "empty_vehicle_image", maxCount: 1 },
]);

const router = Router();

// client information related
router.get("/get-client-name", authMiddleware, o2dController.getAllClientNamesList);
router.post("/create-new-customer", authMiddleware, o2dController.createNewCustomerProfile);
router.get("/retrieve-all-customers", authMiddleware, o2dController.retrieveAllCustomersList);
router.get(
  "/retrieve-customer-by-id/:id",
  authMiddleware,
  o2dController.retrieveCustomerDetailsById
);
router.put(
  "/update-existing-customer/:id",
  authMiddleware,
  o2dController.updateExistingCustomerDetails
);
router.post("/get-crm-and-sales-person", authMiddleware, o2dController.getCrmAndSalesPerson);
router.post("/update-crm-and-sales-person", authMiddleware, o2dController.updateCrmAndSalesPerson);
// router.delete('/remove-customer-record/:id', authMiddleware, o2dController.removeCustomerRecordById); - todo

// sale order related
router.post("/create-sale-order", authMiddleware, o2dController.createSaleOrder);
router.get("/get-all-sale-order", authMiddleware, o2dController.getAllSaleOrder);
router.get("/get-sale-order-by-id/:id", authMiddleware, o2dController.getSaleOrderById);
router.put("/update-sale-order/:id", authMiddleware, o2dController.updateSaleOrder);
router.delete("/deleteSaleOrder/:id", authMiddleware, o2dController.deleteSaleOrder);
router.post("/check-credit-limit", authMiddleware, o2dController.checkCreditLimit);

// credit limit approval phase
router.get(
  "/get-credit-limit-reached-data",
  authMiddleware,
  o2dController.getCreditLimitReachedData
);
router.post(
  "/approve-credit-limit-exceeded-sale",
  authMiddleware,
  o2dController.approveCreditLimitExceededSale
);

// sale order related
router.post("/sale-order-slip-generation", authMiddleware, o2dController.generateSaleOrderSlip);

// so generator accounts team related
router.get(
  "/get-so-generation-request-data",
  authMiddleware,
  o2dController.getSOGenerationRequestData
);
router.post(
  "/complete-so-generation-request",
  authMiddleware,
  o2dController.completeSOGenerationRequest
);
router.get(
  "/get-completed-so-generation-request-data",
  authMiddleware,
  o2dController.getCompletedSOGenerationRequestData
);

// crm phase
// this api is used to get data for the crm dashbaord
router.get("/get-assigned-so-by-crm", authMiddleware, o2dController.getAssignedSOByCRM);
router.post(
  "/update-dispatch-information",
  authMiddleware,
  o2dController.updateDispatchInformation
);
router.post("/assign-to-vehicle-executive", authMiddleware, o2dController.assignToVehicleExecutive);
router.post(
  "/assign-order-to-invoice-executive",
  authMiddleware,
  o2dController.assignOrderToInvoiceExecutive
);
router.post(
  "/intimation-and-thank-you-data-update",
  authMiddleware,
  o2dController.intimationAndThankYouData
);
router.post("/update-payment-information", authMiddleware, o2dController.updatePaymentInformation);
router.post(
  "/update-delivery-and-weight-information",
  authMiddleware,
  o2dController.updateDeliveryAndWeightInformation
);
router.post("/update-po-related", authMiddleware, o2dController.updatePoRelated);
router.post("/sale-orders/:id/remarks", authMiddleware, o2dController.addRemarksToOrder);
router.get("/sale-orders/:id/remarks", authMiddleware, o2dController.getRemarksForOrder);
router.put(
  "/sale-orders/:id/remarks/:remarkId",
  authMiddleware,
  o2dController.updateRemarksForOrder
);
router.delete(
  "/sale-orders/:id/remarks/:remarkId",
  authMiddleware,
  o2dController.deleteRemarksForOrder
);
router.post(
  "/get-specific-sale-order-information",
  authMiddleware,
  o2dController.getSpecificSaleOrderInformation
);
router.post(
  "/split-order-into-multiple-orders",
  authMiddleware,
  o2dController.splitOrderIntoMultipleOrders
);

// vehicle arrange phase
router.get(
  "/get-vehicle-executive-assigned-data",
  authMiddleware,
  o2dController.getVehicleExecutiveAssignedData
);
router.get(
  "/vehicle-executive-work-history",
  authMiddleware,
  o2dController.getVehicleExecutiveWorkHistory
);
router.post(
  "/mark-as-delivered-by-transport-executive",
  authMiddleware,
  transportExecutiveUpload,
  o2dController.markAsDeliveredByTransportExecutive
);

router.post("/update-bilty-document", authMiddleware, o2dController.updateBiltyDocument);
router.post(
  "/update-kanta-parchi-document",
  authMiddleware,
  o2dController.updateKantaParchiDocument
);

// invoice generation phase
router.get(
  "/get-invoice-generation-request-data",
  authMiddleware,
  o2dController.getInvoiceGenerationRequestData
);
router.post(
  "/update-invoice-and-dispatch-info",
  authMiddleware,
  o2dController.updateInvoiceAndDispatchInfo
);
router.get(
  "/get-invoice-executive-completed-data",
  authMiddleware,
  o2dController.getInvoiceExecutiveCompletedData
);

// complaints related
router.post(
  "/sale-orders/:id/complaints",
  authMiddleware,
  o2dController.createComplaintForSaleOrder
);

router.get(
  "/sale-orders/:id/complaints",
  authMiddleware,
  o2dController.getAllComplaintsForSaleOrder
);

router.get(
  "/sale-orders/:id/complaints/:complaintId",
  authMiddleware,
  o2dController.getComplaintDetailsForSaleOrder
);

router.put(
  "/sale-orders/:id/complaints/:complaintId",
  authMiddleware,
  o2dController.updateComplaintDetailsForSaleOrder
);

router.post(
  "/sale-orders/:id/complaints/:complaintId",
  authMiddleware,
  vehicleAndInvoiceUpload,
  o2dController.addVehicleAndInvoiceDataToComplaint
);

router.delete(
  "/sale-orders/:id/complaints/:complaintId",
  authMiddleware,
  o2dController.deleteComplaintForSaleOrder
);

router.post(
  "/update-callaction-information",
  authMiddleware,
  o2dController.updateCallActionInformation
);
router.get("/get-call-complaint-data", authMiddleware, o2dController.getCallComplaintData);
router.get("/get-crm-pending-tasks", authMiddleware, o2dController.getCrmPendingTasks);
router.post("/plant-visit-info-update", authMiddleware, o2dController.updatePlantVisitInformation);
router.post(
  "/complaint-closure-info-update",
  authMiddleware,
  o2dController.updateComplaintClosureInformation
);

// jatin dashboard related apis
router.get("/get-cn-dn-issue-data", authMiddleware, o2dController.getCnDnIssueData);
router.get("/get-cn-dn-work-history", authMiddleware, o2dController.getCnDnWorkHistory);
router.get("/get-interest-note-issue-data", authMiddleware, o2dController.getInterestNoteIssueData);
router.get(
  "/get-interest-note-issue-work-history",
  authMiddleware,
  o2dController.getInterestNoteIssueWorkHistory
);
router.get(
  "/get-uncollected-interest-note-data",
  authMiddleware,
  o2dController.getUncollectedInterestNoteData
);
router.get(
  "/get-collected-interest-note-data",
  authMiddleware,
  o2dController.getCollectedInterestNoteData
);

// admin dashboard related apis
router.get(
  "/get-admin-dashboard-cards-data",
  authMiddleware,
  o2dController.getAdminDashboardCardsData
);
router.post(
  "/get-all-sale-orders-admin-dashboard",
  authMiddleware,
  o2dController.getActiveSaleOrdersAdminDashboard
);

// overdue summary
router.get("/get-overdue-report-data", authMiddleware, o2dController.getOverdueReportData);
router.get("/get-payment-collected-data", authMiddleware, o2dController.getPaymentCollectedData);

router.post(
  "/update-overdue-summary-report-information",
  authMiddleware,
  o2dController.updateOverdueSummaryReportInformation
);

// for tally integration
router.post("/test-api-for-tally-integration", o2dController.testApiForTallyIntegration);
router.post("/so-orders-from-tally", documentUpload, o2dController.receiveSoOrdersFromTally);
router.post(
  "/invoice-details-from-tally",
  documentUpload,
  o2dController.receiveInvoiceDetailsFromTally
);
router.post(
  "/get-credit-debit-note-from-tally",
  documentUpload,
  o2dController.getCreditDebitNoteFromTally
);
router.post(
  "/interest-note-details-from-tally",
  documentUpload,
  o2dController.receiveInterestNoteDetailsFromTally
);
router.post("/invoice-bill-update-from-tally", o2dController.updateInvoiceBillFromTally);

// this api is used to upload the pdf for the invoice
router.post("/invoice-pdf-url-update", authMiddleware, o2dController.updateInvoicePdfUrl);

// sales team dashboard
router.get(
  "/sales-team-dashboard-pending-orders-data",
  authMiddleware,
  o2dController.getSalesTeamDashboardPendingOrdersData
);
router.get(
  "/sales-team-dashboard-delay-dispatch-till-date",
  authMiddleware,
  o2dController.getSalesTeamDashboardDelayDispatchTillDate
);
router.get(
  "/sales-team-dashboard-pending-dispatch-overview",
  authMiddleware,
  o2dController.getSalesTeamDashboardPendingDispatchOverview
);

// receiving details
router.put(
  "/update-receiving-details",
  authMiddleware,
  documentUpload,
  o2dController.updateReceivingDetails
);

// link share feature
router.get("/generate-shareable-link", authMiddleware, o2dController.getShareableDocumentLink);
router.get("/get-public-order-documents", o2dController.getPublicOrderDocuments);

router.get("/get-order-pdfs/:id", authMiddleware, o2dController.getOrderPdfs);

// Get specific sales order by ID for editing
router.get("/get-sales-order-by-id/:id", authMiddleware, o2dController.getSalesOrderById);

// Update editable sales order details
router.put("/update-sales-order-details", authMiddleware, o2dController.updateSalesOrderDetails);

// 1. Submit edit requests for approval (bypasses direct update on sales_orders)
router.post(
  "/create-sales-order-update-requests",
  authMiddleware,
  o2dController.createSalesOrderUpdateRequests
);

// 2. Fetch all update request records & history for a specific order
router.get(
  "/get-sales-order-update-history/:orderId",
  authMiddleware,
  o2dController.getSalesOrderUpdateHistory
);

// Sales Team Lead: Order update requests & approvals
router.get(
  "/get-all-order-update-requests",
  authMiddleware,
  o2dController.getAllOrderUpdateRequests
);
router.post("/review-order-update-request", authMiddleware, o2dController.reviewOrderUpdateRequest);

router.get(
  "/get-assigned-delivery-and-weight-by-crm",
  authMiddleware,
  o2dController.getAssignedDeliveryAndWeightByCRM
);

router.post(
  "/sales-orders/:orderId/partial",
  authMiddleware,
  o2dController.createPartialSalesOrder
);

router.get("/get-quality-unchecked-data", authMiddleware, o2dController.getQualityUncheckedData);

// CRM KPI related APIs
router.get(
  "/get-crm-kpi-total-dispatch-plan-by-date",
  authMiddleware,
  o2dController.getCrmKpiTotalDispatchPlanByDate
);

router.get(
  "/get-crm-kpi-total-dispatch-actual-by-date",
  authMiddleware,
  o2dController.getCrmKpiTotalDispatchActualByDate
);

router.get(
  "/get-crm-kpi-total-payment-collection-plan-by-date",
  authMiddleware,
  o2dController.getCrmKpiTotalPaymentCollectionPlanByDate
);

router.get(
  "/get-crm-kpi-total-payment-collection-actual-by-date",
  authMiddleware,
  o2dController.getCrmKpiTotalPaymentCollectionActualByDate
);

router.get(
  "/get-crm-kpi-complaint-counts-by-date",
  authMiddleware,
  o2dController.getCrmKpiComplaintCountsByDate
);

router.get("/get-crm-kpi-promises", authMiddleware, o2dController.getCrmKpiPromises);

router.post("/save-crm-kpi-promises", authMiddleware, o2dController.saveCrmKpiPromises);

router.get("/get-crm-kpi-week-freezes", authMiddleware, o2dController.getCrmKpiWeekFreezes);

router.post("/freeze-crm-kpi-weeks", authMiddleware, o2dController.freezeCrmKpiWeeks);

router.post("/defreeze-crm-kpi-weeks", authMiddleware, o2dController.defreezeCrmKpiWeeks);

router.post("/save-crm-kpi-manual-values", authMiddleware, o2dController.saveCrmKpiManualValues);

router.get("/get-daywise-sale-data", o2dController.getDaywiseSaleData);
router.get("/get-sales-person-performance-data", o2dController.getSalesPersonPerformanceData);
router.get("/get-average-sale-rate", o2dController.getAverageSaleRate);
router.get("/get-client-weekly-sales", o2dController.getClientWeeklySales);

// CRM Weekly Report related APIs

router.get(
  "/get-crm-pending-dispatch-data",
  authMiddleware,
  o2dController.getCrmPendingDispatchData
);

router.get(
  "/get-crm-delay-dispatch-data-this-week",
  authMiddleware,
  o2dController.getCrmDelayDispatchDataThisWeek
);

router.get(
  "/get-crm-delay-dispatch-backlog-data-this-week",
  authMiddleware,
  o2dController.getCrmDelayDispatchBacklogDataThisWeek
);

router.get(
  "/get-crm-pending-payments-data",
  authMiddleware,
  o2dController.getCrmPendingPaymentsData
);

router.get(
  "/get-crm-payments-delay-data-this-week",
  authMiddleware,
  o2dController.getCrmPaymentsDelayDataThisWeek
);

// router.get(
//   "/get-crm-payments-backlog-data-this-week",
//   authMiddleware,
//   o2dController.getCrmPaymentsBacklogDataThisWeek
// );

router.get(
  "/get-crm-complaints-data-this-week",
  authMiddleware,
  o2dController.getCrmComplaintsDataThisWeek
);

router.get(
  "/get-crm-replacements-data-this-week",
  authMiddleware,
  o2dController.getCrmReplacementsDataThisWeek
);

// Existing
router.get("/get-client-weekly-sales", o2dController.getClientWeeklySales);

// New dashboard & planning endpoints
router.get("/get-client-weekly-dashboard", o2dController.getClientWeeklyDashboard);
router.put("/upsert-client-weekly-plan", o2dController.upsertClientWeeklyPlan);
router.put("/bulk-upsert-client-weekly-plans", o2dController.bulkUpsertClientWeeklyPlans);
router.get("/get-weekly-followup-history", o2dController.getWeeklyFollowupHistory);
router.get("/get-client-followup-history/:customerId", o2dController.getClientFollowupHistory);
router.patch("/update-customer-category/:customerId", o2dController.updateCustomerCategory);
router.put("/upsert-weekly-followup-column", o2dController.upsertWeeklyFollowupColumn);

router.post("/save-crm-kpi-monthly-values", authMiddleware, o2dController.saveCrmKpiMonthlyValues);

router.get("/sales-orders-summary", o2dController.getSalesOrdersSummary);
router.use("/hidden-rows", hiddenRowsRoutes);
router.use("/manual-entries", manualEntriesRoutes);

router.get("/credit-debit-notes-summary", authMiddleware, o2dController.getCreditDebitNotesSummary);

export default router;
