import jwt from "jsonwebtoken";
import config from "../config/env.js";
import o2dService from "../services/o2d.service.js";
import uploadFileToS3 from "../utils/helpers/uploadSOToS3.js";
import uploadPdfToS3 from "../utils/helpers/uploadSOToS3.js";
import errorLogsService from "../services/errorLogs.service.js";

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_CATEGORIES = new Set(["A+", "A", "B", "C", "REVIVAL"]);

const isValidDateString = (val) => typeof val === "string" && DATE_REGEX.test(val);

class O2dController {
  createSaleOrder = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const order = await o2dService.createSaleOrder(req.body, userId);

      return res.status(201).json({
        status: "success",
        message: "Sales order created successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  getAllClientNamesList = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      let clientName = await o2dService.getAllClientNamesList(userId);

      if (!clientName) {
        clientName = [];
      }

      const staticClientNameList = [];

      return res.status(200).json({
        status: "success",
        message: "Client name retrieved successfully",
        data: clientName.concat(staticClientNameList),
      });
    } catch (error) {
      next(error);
    }
  };

  createNewCustomerProfile = async (req, res, next) => {
    try {
      const newCustomerProfile = await o2dService.createNewCustomerProfile(req.body);

      return res.status(201).json({
        status: "success",
        message: "New customer profile created successfully",
        data: newCustomerProfile,
      });
    } catch (error) {
      next(error);
    }
  };

  retrieveAllCustomersList = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const customersList = await o2dService.retrieveAllCustomersList(userId);

      return res.status(200).json({
        status: "success",
        message: "All customers retrieved successfully",
        data: customersList[0],
        userDetails: customersList[1],
      });
    } catch (error) {
      next(error);
    }
  };

  retrieveCustomerDetailsById = async (req, res, next) => {
    try {
      const { id } = req.params;
      const customerDetails = await o2dService.retrieveCustomerDetailsById(id);

      if (!customerDetails) {
        return res.status(404).json({
          status: "error",
          message: "Customer record not found",
        });
      }

      return res.status(200).json({
        status: "success",
        message: "Customer details retrieved successfully",
        data: customerDetails,
      });
    } catch (error) {
      next(error);
    }
  };

  updateExistingCustomerDetails = async (req, res, next) => {
    try {
      const { id } = req.params;

      const updatedCustomerDetails = await o2dService.updateExistingCustomerDetails(id, req.body);

      if (!updatedCustomerDetails) {
        return res.status(404).json({
          status: "error",
          message: "Customer record not found or could not be updated",
        });
      }

      return res.status(200).json({
        status: "success",
        message: "Customer details updated successfully",
        data: updatedCustomerDetails,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmAndSalesPerson = async (req, res, next) => {
    try {
      const { crm, sales_person } = req.body;

      if (!crm && !sales_person) {
        return res.status(400).json({
          status: "error",
          message: "Please Provide CRM or Sales Person",
        });
      }

      const customerDetails = await o2dService.getCrmAndSalesPerson(crm, sales_person);

      if (!customerDetails) {
        return res.status(404).json({
          status: "error",
          message: "Customer record not found",
        });
      }

      return res.status(200).json({
        status: "success",
        message: "Customer details retrieved successfully",
        data: customerDetails,
      });
    } catch (error) {
      next(error);
    }
  };

  updateCrmAndSalesPerson = async (req, res, next) => {
    try {
      const { id, crm, sales_person } = req.body;

      const updatedCustomerDetails = await o2dService.updateCrmAndSalesPerson(
        id,
        crm,
        sales_person
      );

      if (!updatedCustomerDetails) {
        return res.status(404).json({
          status: "error",
          message: "Customer record not found or already deleted",
        });
      }

      return res.status(200).json({
        status: "success",
        message: "Customer details updated successfully",
        data: updatedCustomerDetails,
      });
    } catch (error) {
      next(error);
    }
  };

  removeCustomerRecordById = async (req, res, next) => {
    try {
      const { id } = req.params;
      const deletedCustomerRecord = await o2dService.removeCustomerRecordById(id);

      if (!deletedCustomerRecord) {
        return res.status(404).json({
          status: "error",
          message: "Customer record not found or already deleted",
        });
      }

      return res.status(200).json({
        status: "success",
        message: "Customer record deleted successfully",
      });
    } catch (error) {
      next(error);
    }
  };

  getAllSaleOrder = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      if (!userId) {
        return res.status(401).json({ status: "error", message: "Unauthorized" });
      }

      const { page, pageSize } = req.query;
      const result = await o2dService.getAllSaleOrder(userId, page, pageSize);

      return res.status(200).json({
        status: "success",
        message: "Sales orders retrieved successfully",
        data: result.orders,
        pagination: result.pagination,
        summary: result.summary,
      });
    } catch (error) {
      next(error);
    }
  };

  getSaleOrderById = async (req, res, next) => {
    try {
      const { id } = req.params;
      const order = await o2dService.getSaleOrderById(id);

      if (!order) {
        return res.status(404).json({
          status: "error",
          message: "Sales order not found",
        });
      }

      return res.status(200).json({
        status: "success",
        message: "Sales order retrieved successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  updateSaleOrder = async (req, res, next) => {
    try {
      const { id } = req.params;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.updateSaleOrder(id, req.body, userId);

      if (!updatedOrder) {
        return res.status(404).json({
          status: "error",
          message: "Sales order not found",
        });
      }

      return res.status(200).json({
        status: "success",
        message: "Sales order updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  deleteSaleOrder = async (req, res, next) => {
    try {
      const { id } = req.params;
      const deletedOrder = await o2dService.deleteSaleOrder(id);

      if (!deletedOrder) {
        return res.status(404).json({
          status: "error",
          message: "Sales order not found",
        });
      }

      return res.status(200).json({
        status: "success",
        message: "Sales order deleted successfully",
      });
    } catch (error) {
      next(error);
    }
  };

  checkCreditLimit = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const order = await o2dService.checkCreditLimit(req.body, userId);

      return res.status(200).json({
        status: "success",
        message: "Credit limit checked successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  getCreditLimitReachedData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const { view, page, pageSize, search } = req.query;
      const result = await o2dService.getCreditLimitReachedData(
        req.body,
        userId,
        view,
        page,
        pageSize,
        search
      );
      return res.status(200).json({
        status: "success",
        message: "Credit limit reached data retrieved successfully",
        data: view === "processed" ? result.orders : result,
        ...(view === "processed" && {
          pagination: result.pagination,
          totalCount: result.totalCount,
        }),
      });
    } catch (error) {
      next(error);
    }
  };

  approveCreditLimitExceededSale = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const order = await o2dService.approveCreditLimitExceededSale(req.body, userId);
      return res.status(200).json({
        status: "success",
        message: "Credit limit exceeded sale approved successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  generateSaleOrderSlip = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const order = await o2dService.generateSaleOrderSlip(req.body, userId);

      return res.status(200).json({
        status: "success",
        message: "Sales order slip generated successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  getSOGenerationRequestData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const order = await o2dService.getSOGenerationRequestData(userId);

      return res.status(200).json({
        status: "success",
        message: "Sales order slip generation request data retrieved successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  completeSOGenerationRequest = async (req, res, next) => {
    try {
      const { id, document_url } = req.body;
      const role = req.user?.role;
      const userId = req.user?.id;

      const order = await o2dService.completeSOGenerationRequest(id, userId, document_url);

      return res.status(200).json({
        status: "success",
        message: "Sales order slip generation request completed successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  getCompletedSOGenerationRequestData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const { page, pageSize, search } = req.query;
      const result = await o2dService.getCompletedSOGenerationRequestData(
        userId,
        page,
        pageSize,
        search
      );
      return res.status(200).json({
        status: "success",
        message: "Sales order slip generation request completed successfully",
        data: result.orders,
        pagination: result.pagination,
      });
    } catch (error) {
      next(error);
    }
  };

  getAssignedSOByCRM = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const {
        page,
        pageSize,
        deliveryStartDate,
        deliveryEndDate,
        orderStatus,
        dispatchType,
        delayReason,
        search,
        receivingProofPending,
      } = req.query;
      const result = await o2dService.getAssignedSOByCRM(
        userId,
        page,
        pageSize,
        deliveryStartDate,
        deliveryEndDate,
        orderStatus,
        dispatchType,
        delayReason,
        search,
        receivingProofPending === "true"
      );
      return res.status(200).json({
        status: "success",
        message: "Sales order slip generation request completed successfully",
        data: result.orders,
        pagination: result.pagination,
      });
    } catch (error) {
      next(error);
    }
  };

  updateDispatchInformation = async (req, res, next) => {
    try {
      const { id, dispatch_status, dispatch_type, dispatch_at, delay_reason } = req.body;
      const userId = req.user?.id || null;
      const userName = req.user?.name || req.user?.username || null;

      const updatedOrder = await o2dService.updateDispatchInformation(
        id,
        dispatch_type,
        dispatch_status,
        userId,
        dispatch_at,
        delay_reason,
        userName
      );

      return res.status(200).json({
        status: "success",
        message: "Dispatch information updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  updateInvoiceAndDispatchInfo = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const { order_id, actual_dispatch_date, invoices, invoice_completed_at } = req.body;

      if (!order_id) {
        return res.status(400).json({
          status: "error",
          message: "order_id is required",
        });
      }

      const updatedOrder = await o2dService.updateInvoiceAndDispatchInfo(
        order_id,
        { actual_dispatch_date, invoices, invoice_completed_at },
        userId
      );

      return res.status(200).json({
        status: "success",
        message: "Dispatch information updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  getInvoiceExecutiveCompletedData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const { page, pageSize, search, missingPdf } = req.query;
      const result = await o2dService.getInvoiceExecutiveCompletedData(
        userId,
        page,
        pageSize,
        search,
        missingPdf
      );
      return res.status(200).json({
        status: "success",
        message: "Invoice executive completed data retrieved successfully",
        data: result.orders,
        pagination: result.pagination,
      });
    } catch (error) {
      next(error);
    }
  };

  createComplaintForSaleOrder = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const saleOrderId = req.params.id;

      const complaint = await o2dService.createComplaintForSaleOrder(saleOrderId, req.body, userId);

      return res.status(201).json({
        status: "success",
        message: "Complaint created successfully",
        data: complaint,
      });
    } catch (error) {
      next(error);
    }
  };

  getAllComplaintsForSaleOrder = async (req, res, next) => {
    try {
      const saleOrderId = req.params.id;

      const complaints = await o2dService.getAllComplaintsForSaleOrder(saleOrderId);

      return res.status(200).json({
        status: "success",
        message: "Complaints fetched successfully",
        data: complaints,
      });
    } catch (error) {
      next(error);
    }
  };

  getComplaintDetailsForSaleOrder = async (req, res, next) => {
    try {
      const { id, complaintId } = req.params;

      const complaint = await o2dService.getComplaintDetailsForSaleOrder(id, complaintId);

      return res.status(200).json({
        status: "success",
        message: "Complaint details fetched successfully",
        data: complaint,
      });
    } catch (error) {
      next(error);
    }
  };

  updateComplaintDetailsForSaleOrder = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const { id, complaintId } = req.params;

      const complaint = await o2dService.updateComplaintDetailsForSaleOrder(
        id,
        complaintId,
        req.body,
        userId
      );

      return res.status(200).json({
        status: "success",
        message: "Complaint updated successfully",
        data: complaint,
      });
    } catch (error) {
      next(error);
    }
  };

  addVehicleAndInvoiceDataToComplaint = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const { id, complaintId } = req.params;

      const complaint = await o2dService.addVehicleAndInvoiceDataToComplaint(
        id,
        complaintId,
        req.body,
        req.files || {},
        userId
      );

      return res.status(200).json({
        status: "success",
        message: "Added complaint replacement data successfully",
        data: complaint,
      });
    } catch (error) {
      next(error);
    }
  };

  deleteComplaintForSaleOrder = async (req, res, next) => {
    try {
      const { id, complaintId } = req.params;

      await o2dService.deleteComplaintForSaleOrder(id, complaintId);

      return res.status(200).json({
        status: "success",
        message: "Complaint deleted successfully",
      });
    } catch (error) {
      next(error);
    }
  };

  updateCallActionInformation = async (req, res, next) => {
    try {
      const { id } = req.body;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.updateCallActionInformation(id, userId, req.body);

      return res.status(200).json({
        status: "success",
        message: "Call Action Information updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmKpiTotalDispatchActualByDate = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (
      //   department !== "admin" ||
      //   !["admin", "executive assistant", "management"].includes(role)
      // ) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      // const data = await o2dService.getCrmKpiTotalDispatchActualByDate();
      const { startDate = null, endDate = null } = req.query;
      const data = await o2dService.getCrmKpiTotalDispatchActualByDate(startDate, endDate);

      return res.status(200).json({
        status: "success",
        message: "Total Dispatch actual retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmKpiTotalPaymentCollectionPlanByDate = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (
      //   department !== "admin" ||
      //   !["admin", "executive assistant", "management"].includes(role)
      // ) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      // const data = await o2dService.getCrmKpiTotalPaymentCollectionPlanByDate();
      const { startDate = null, endDate = null } = req.query;
      const data = await o2dService.getCrmKpiTotalPaymentCollectionPlanByDate(startDate, endDate);

      return res.status(200).json({
        status: "success",
        message: "Payment Collection plan retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmKpiTotalPaymentCollectionActualByDate = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (
      //   department !== "admin" ||
      //   !["admin", "executive assistant", "management"].includes(role)
      // ) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const data = await o2dService.getCrmKpiTotalPaymentCollectionActualByDate();

      return res.status(200).json({
        status: "success",
        message: "Payment Collection actual retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmKpiComplaintCountsByDate = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (
      //   department !== "admin" ||
      //   !["admin", "executive assistant", "management"].includes(role)
      // ) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const data = await o2dService.getCrmKpiComplaintCountsByDate();

      return res.status(200).json({
        status: "success",
        message: "CRM complaint counts retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmKpiPromises = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (
      //   department !== "admin" ||
      //   !["admin", "executive assistant", "management"].includes(role)
      // ) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const data = await o2dService.getCrmKpiPromises();

      return res.status(200).json({
        status: "success",
        message: "CRM KPI promises retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  saveCrmKpiPromises = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (
      //   department !== "admin" ||
      //   !["admin", "executive assistant", "management"].includes(role)
      // ) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const data = await o2dService.saveCrmKpiPromises(req.body?.promises);

      return res.status(200).json({
        status: "success",
        message: "CRM KPI promises saved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  saveCrmKpiManualValues = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (
      //   department !== "admin" ||
      //   !["admin", "executive assistant", "management"].includes(role)
      // ) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const data = await o2dService.saveCrmKpiManualValues(req.body?.values);

      return res.status(200).json({
        status: "success",
        message: "Manual KPI values saved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  getDaywiseSaleData = async (req, res, next) => {
    try {
      const { fromDate, toDate } = req.query;

      if (!fromDate || !toDate) {
        return res.status(400).json({
          status: "error",
          message: "fromDate and toDate are required",
        });
      }

      const data = await o2dService.getDaywiseSaleData({
        fromDate,
        toDate,
      });

      return res.status(200).json({
        status: "success",
        message: "Daywise Sale Data retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  getSalesPersonPerformanceData = async (req, res, next) => {
    try {
      const { fromDate, toDate } = req.query;

      if (!fromDate || !toDate) {
        return res.status(400).json({
          status: "error",
          message: "fromDate and toDate are required",
        });
      }

      const data = await o2dService.getSalesPersonPerformanceData({
        fromDate,
        toDate,
      });

      return res.status(200).json({
        status: "success",
        message: "Sales Person Performance Data retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  getAverageSaleRate = async (req, res, next) => {
    try {
      const { fromDate, toDate } = req.query;

      // dates are optional, but if one is given both must be given
      if ((fromDate && !toDate) || (!fromDate && toDate)) {
        return res.status(400).json({
          status: "error",
          message: "Provide both fromDate and toDate, or neither",
        });
      }

      const data = await o2dService.getAverageSaleRate({ fromDate, toDate });

      return res.status(200).json({
        status: "success",
        message: "Average sale rate retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  getClientWeeklySales = async (req, res, next) => {
    try {
      const { weekStart } = req.query; // optional, any date inside the desired week

      if (weekStart && !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
        return res.status(400).json({
          status: "error",
          message: "weekStart must be in YYYY-MM-DD format",
        });
      }

      const data = await o2dService.getClientWeeklySales({ weekStart });

      return res.status(200).json({
        status: "success",
        message: "Client weekly sales retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmKpiWeekFreezes = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (
      //   department !== "admin" ||
      //   !["admin", "executive assistant", "management"].includes(role)
      // ) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const data = await o2dService.getCrmKpiWeekFreezes();

      return res.status(200).json({ status: "success", data });
    } catch (error) {
      next(error);
    }
  };

  freezeCrmKpiWeeks = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (
      //   department !== "admin" ||
      //   !["admin", "executive assistant", "management"].includes(role)
      // ) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const data = await o2dService.freezeCrmKpiWeeks(req.body?.weeks, req.user?.id);

      return res.status(200).json({ status: "success", data });
    } catch (error) {
      next(error);
    }
  };

  defreezeCrmKpiWeeks = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      //      if (
      //   department !== "admin" ||
      //   !["admin", "executive assistant", "management"].includes(role)
      // ) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const data = await o2dService.defreezeCrmKpiWeeks(req.body?.weekStarts);

      return res.status(200).json({ status: "success", data });
    } catch (error) {
      next(error);
    }
  };

  getCallComplaintData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const complaint = await o2dService.getCallComplaintData(userId);

      return res.status(200).json({
        status: "success",
        message: "Call Complaint Data retrieved successfully",
        data: complaint,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmPendingTasks = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const tasks = await o2dService.getCrmPendingTasks(userId);

      return res.status(200).json({
        status: "success",
        message: "CRM pending tasks retrieved successfully",
        data: tasks,
      });
    } catch (error) {
      next(error);
    }
  };

  updatePlantVisitInformation = async (req, res, next) => {
    try {
      const { id } = req.body;
      const userId = req.user?.id || null;
      const updatedOrder = await o2dService.updatePlantVisitInformation(id, userId, req.body);
      return res.status(200).json({
        status: "success",
        message: "Plant Visit Information updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  updateComplaintClosureInformation = async (req, res, next) => {
    try {
      const { complaint_id } = req.body;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.updateComplaintClosureInformation(complaint_id, userId);

      return res.status(200).json({
        status: "success",
        message: "Complaint Closure Information updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  getCnDnIssueData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const order = await o2dService.getCnDnIssueData(userId);

      return res.status(200).json({
        status: "success",
        message: "CN/DN Issue Data retrieved successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  getCnDnWorkHistory = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const { page, pageSize, search } = req.query;
      const result = await o2dService.getCnDnWorkHistory(userId, page, pageSize, search);

      return res.status(200).json({
        status: "success",
        message: "CN/DN Work History retrieved successfully",
        data: result.orders,
        pagination: result.pagination,
      });
    } catch (error) {
      next(error);
    }
  };

  getInterestNoteIssueData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const order = await o2dService.getInterestNoteIssueData(userId);

      return res.status(200).json({
        status: "success",
        message: "Interest Note Issue Data retrieved successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  getInterestNoteIssueWorkHistory = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const { page, pageSize, search } = req.query;
      const result = await o2dService.getInterestNoteIssueWorkHistory(
        userId,
        page,
        pageSize,
        search
      );

      return res.status(200).json({
        status: "success",
        message: "Interest Note Issue Work History retrieved successfully",
        data: result.orders,
        pagination: result.pagination,
      });
    } catch (error) {
      next(error);
    }
  };

  getUncollectedInterestNoteData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const order = await o2dService.getUncollectedInterestNoteData(userId);

      return res.status(200).json({
        status: "success",
        message: "Uncollected Interest Note Data retrieved successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  getCollectedInterestNoteData = async (req, res, next) => {
    try {
      const { page, pageSize, search } = req.query;
      const result = await o2dService.getCollectedInterestNoteData(page, pageSize, search);

      return res.status(200).json({
        status: "success",
        message: "Collected Interest Note Data retrieved successfully",
        data: result.orders,
        pagination: result.pagination,
        totalInterestAmount: result.totalInterestAmount,
      });
    } catch (error) {
      next(error);
    }
  };

  getAdminDashboardCardsData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const isDrossOrder = req.query.is_dross_order === "true";

      const order = await o2dService.getAdminDashboardCardsData(userId, isDrossOrder);

      return res.status(200).json({
        status: "success",
        message: "Admin Dashboard Cards Data retrieved successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  getActiveSaleOrdersAdminDashboard = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const {
        delivery_start_date,
        delivery_end_date,
        order_status,
        page,
        pageSize,
        is_dross_order,
        search,
      } = req.body;
      const result = await o2dService.getActiveSaleOrdersAdminDashboard(
        userId,
        delivery_start_date,
        delivery_end_date,
        order_status,
        page,
        pageSize,
        is_dross_order === true,
        search
      );
      return res.status(200).json({
        status: "success",
        message: "Active Sale Orders Admin Dashboard Data retrieved successfully",
        data: result.orders,
        pagination: result.pagination,
      });
    } catch (error) {
      next(error);
    }
  };

  getOverdueReportData = async (req, res, next) => {
    try {
      const { id } = req.body;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.getOverdueReportData(id, userId);

      res.status(200).json({
        status: "success",
        message: "Overdue Report Data retrieved successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  getPaymentCollectedData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const {
        page = 1,
        pageSize = 25,
        search = "",
        status = "All",
        invoiceDateFrom = "",
        invoiceDateTo = "",
        dueDateFrom = "",
        dueDateTo = "",
        overdueDaysMin = "",
        overdueDaysMax = "",
      } = req.query;

      const result = await o2dService.getPaymentCollectedData(userId, {
        page,
        pageSize,
        search,
        status,
        invoiceDateFrom,
        invoiceDateTo,
        dueDateFrom,
        dueDateTo,
        overdueDaysMin,
        overdueDaysMax,
      });

      return res.status(200).json({
        status: "success",
        message: "Overdue Report Data retrieved successfully",
        data: result.orders,
        pagination: result.pagination,
        summary: result.summary,
      });
    } catch (error) {
      next(error);
    }
  };

  updateOverdueSummaryReportInformation = async (req, res, next) => {
    try {
      const { id } = req.body;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.updateOverdueSummaryReportInformation(
        id,
        userId,
        req.body
      );

      res.status(200).json({
        status: "success",
        message: "Overdue Summary Report Information updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  testApiForTallyIntegration = async (req, res, next) => {
    try {
      console.log("req.body", req.body);
      return res.status(200).json({
        status: "success",
        message: "Tally integration test API called successfully",
        data: req.body,
      });
    } catch (error) {
      next(error);
    }
  };

  receiveSoOrdersFromTally = async (req, res, next) => {
    try {
      // 1. Flexibly parse the JSON payload
      let salesOrdersData = req.body;

      if (typeof req.body.so_orders_data === "string") {
        salesOrdersData = JSON.parse(req.body.so_orders_data);
      } else if (typeof req.body.salesOrders === "string") {
        salesOrdersData = { salesOrders: JSON.parse(req.body.salesOrders) };
      }

      // 2. Validation Guard
      if (!salesOrdersData || !Array.isArray(salesOrdersData.salesOrders)) {
        return res.status(400).json({
          status: "fail",
          message: "Invalid payload: 'salesOrders' array is missing or invalid.",
        });
      }

      const isCrmExists = await o2dService.checkCrmExists(
        salesOrdersData.salesOrders[0]?.terms_of_delivery
      );

      if (isCrmExists) {
        return res.status(400).json({
          status: "fail",
          message: "So order rejected because the CRN already exists in the database.",
        });
      }

      // Reject the complete payload before uploading its PDF when any CRN is unknown.
      const missingCrns = await o2dService.findMissingTallyOrderCrns(
        salesOrdersData.salesOrders[0]?.terms_of_delivery
      );

      if (missingCrns.length > 0) {
        return res.status(400).json({
          status: "rejected",
          message: "SO order rejected because the CRN does not exist in the database.",
          missingCrns,
        });
      }

      let pdfUrl = null;

      // 3. Upload PDF to S3 only after all CRNs have been accepted.
      if (req.files?.["pdf-file"]?.[0]) {
        const pdfFile = req.files["pdf-file"][0];
        const year = new Date().getFullYear();
        const s3Path = `sales-orders/${year}`;

        pdfUrl = await uploadPdfToS3(pdfFile, s3Path);
        console.log("PDF uploaded to S3: ", pdfUrl);
      }

      if (!pdfUrl) {
        const message = "SO order was not saved because the PDF was not uploaded to S3.";
        await errorLogsService.createErrorLog("so-orders-from-tally", message, {
          pdfFileReceived: Boolean(req.files?.["pdf-file"]?.[0]),
          salesOrderCount: salesOrdersData.salesOrders.length,
        });
        return res.status(400).json({
          status: "fail",
          message,
        });
      }
      // 4. Pass parsed data and S3 PDF URL to the service
      const updatedOrder = await o2dService.receiveSoOrdersFromTally(salesOrdersData, pdfUrl);

      return res.status(200).json({
        status: "success",
        message: "SO orders and PDF received from Tally successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  receiveInvoiceDetailsFromTally = async (req, res, next) => {
    try {
      const {
        actual_dispatch_date, // invoice date of tally
        invoice_number,
        quantity,
        total_invoice_amount,
        terms_of_delivery,
      } = req.body;

      const crn = terms_of_delivery;

      if (!actual_dispatch_date || !invoice_number || !quantity || !total_invoice_amount || !crn) {
        return res.status(400).json({
          status: "fail",
          message:
            "Invalid payload: 'actual_dispatch_date', 'invoice_number', 'quantity', 'total_invoice_amount', or 'crn' is missing or invalid.",
        });
      }

      // The invoice total becomes the opening balance in the overdue summary, so it must be a number.
      const invoiceAmount = Number(String(total_invoice_amount).replace(/,/g, "").trim());
      if (!Number.isFinite(invoiceAmount)) {
        return res.status(400).json({
          status: "fail",
          message: "Invalid payload: 'total_invoice_amount' must be a number.",
        });
      }

      // Saves the invoice on the order and creates its overdue summary row in one transaction
      const updatedOrder = await o2dService.receiveInvoiceDetailsFromTally(
        actual_dispatch_date,
        invoice_number,
        quantity,
        total_invoice_amount,
        10,
        crn
      );

      return res.status(200).json({
        status: "success",
        message: "Invoice details received from Tally successfully",
        data: updatedOrder,
      });
    } catch (error) {
      // Record the failure so a lost Tally invoice is visible in error logs
      try {
        await errorLogsService.createErrorLog(
          "invoice-details-from-tally",
          error?.message || "Failed to process invoice details from Tally",
          { statusCode: error?.statusCode || 500, payload: req.body }
        );
      } catch (logError) {
        console.error("Failed to write error log for invoice-details-from-tally: ", logError);
      }
      next(error);
    }
  };

  receiveInterestNoteDetailsFromTally = async (req, res, next) => {
    try {
      // console.log("kjsdlkfjdslk", req.body);

      const updateDetailsInDb = await o2dService.receiveInterestNoteDetailsFromTally(req.body);

      return res.status(200).json({
        status: "success",
        message: "Interest Note details received from Tally successfully",
        data: req.body,
      });
    } catch (error) {
      next(error);
    }
  };

  updateInvoiceBillFromTally = async (req, res, next) => {
    try {
      const updateDetailsInDb = await o2dService.updateInvoiceBillFromTally(req.body);

      return res.status(200).json({
        status: "success",
        message: "Invoice Bill updated from Tally successfully",
        data: updateDetailsInDb,
      });
    } catch (error) {
      next(error);
    }
  };

  updateInvoicePdfUrl = async (req, res, next) => {
    try {
      const { order_id, invoice_number, invoice_url } = req.body;
      const userId = req.user?.id || null;

      // Validate request body
      if (!order_id || !invoice_number || !invoice_url) {
        return res.status(400).json({
          status: "error",
          message: "order_id, invoice_number, and invoice_url are required fields.",
        });
      }

      const updatedOrder = await o2dService.updateInvoicePdfUrl(
        order_id,
        invoice_number,
        invoice_url,
        userId
      );

      return res.status(200).json({
        status: "success",
        message: "Invoice PDF URL updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  getCreditDebitNoteFromTally = async (req, res, next) => {
    try {
      const {
        document_type,
        credit_debit_note_number,
        credit_debit_note_amount,
        credit_debit_note_quantity,
        original_invoice_number,
      } = req.body;

      if (
        !document_type ||
        !credit_debit_note_number ||
        !credit_debit_note_amount ||
        !credit_debit_note_quantity ||
        !original_invoice_number
      ) {
        return res.status(400).json({
          status: "fail",
          message:
            "Invalid payload: 'document_type', 'credit_debit_note_number', 'credit_debit_note_amount', 'credit_debit_note_quantity', or 'original_invoice_number' is missing or invalid.",
        });
      }

      let pdfUrl = null;

      // 1. Upload PDF to S3 if attached
      if (req.files?.["pdf-file"]?.[0]) {
        const pdfFile = req.files["pdf-file"][0];
        const year = new Date().getFullYear();
        const s3Path = `credit-notes/${year}`;

        pdfUrl = await uploadPdfToS3(pdfFile, s3Path);
        console.log("PDF uploaded to S3: ", pdfUrl);
      }

      if (!pdfUrl) {
        return res.status(400).json({
          status: "fail",
          message: "PDF file is required.",
        });
      }

      const updatedOrder = await o2dService.getCreditDebitNoteFromTally(
        document_type,
        credit_debit_note_number,
        credit_debit_note_amount,
        credit_debit_note_quantity,
        pdfUrl,
        original_invoice_number
      );

      return res.status(200).json({
        status: "success",
        message: "Credit Note details retrieved successfully",
        // data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  getSalesTeamDashboardPendingOrdersData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const orders = await o2dService.getSalesTeamDashboardPendingOrdersData(userId);

      return res.status(200).json({
        status: "success",
        message: "Sales team dashboard pending orders data retrieved successfully",
        data: orders,
      });
    } catch (error) {
      next(error);
    }
  };

  getSalesTeamDashboardDelayDispatchTillDate = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const orders = await o2dService.getSalesTeamDashboardDelayDispatchTillDate(userId);

      return res.status(200).json({
        status: "success",
        message: "Sales team dashboard delay dispatch till date retrieved successfully",
        data: orders,
      });
    } catch (error) {
      next(error);
    }
  };

  getSalesTeamDashboardPendingDispatchOverview = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      const orders = await o2dService.getSalesTeamDashboardPendingDispatchOverview(userId);

      return res.status(200).json({
        status: "success",
        message: "Sales team dashboard pending dispatch overview retrieved successfully",
        data: orders,
      });
    } catch (error) {
      next(error);
    }
  };

  updateReceivingDetails = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const { orderId } = req.body;
      let { documents } = req.body;
      let { receiving_kanta_parchi_url: receivingKantaParchiUrl } = req.body;
      const receivingKantaParchiFile = req.files?.["pdf-file"]?.[0];
      const receivingProofFiles = req.files?.["receiving-proof-files"] || [];

      if (typeof documents === "string") {
        try {
          documents = JSON.parse(documents);
        } catch {
          return res.status(400).json({
            status: "error",
            message: "Documents must be a valid JSON array of URLs.",
          });
        }
      }

      // Validate the payload
      if (documents !== undefined && !Array.isArray(documents)) {
        return res.status(400).json({
          status: "error",
          message: "Documents must be an array of URLs.",
        });
      }

      if (
        documents === undefined &&
        receivingKantaParchiUrl === undefined &&
        !receivingKantaParchiFile &&
        receivingProofFiles.length === 0
      ) {
        return res.status(400).json({
          status: "error",
          message: "Receiving details are required.",
        });
      }

      if (!orderId) {
        return res.status(400).json({
          status: "error",
          message: "Sales order ID is required.",
        });
      }

      if (receivingProofFiles.length > 0) {
        const uploadedReceivingProofUrls = await Promise.all(
          receivingProofFiles.map((file) =>
            uploadFileToS3(
              file,
              `${config.s3.uploadPrefix}/sales-orders/${orderId}/crm/receiving-proof`
            )
          )
        );
        documents = [...(documents || []), ...uploadedReceivingProofUrls];
      }

      if (receivingKantaParchiFile) {
        receivingKantaParchiUrl = await uploadFileToS3(
          receivingKantaParchiFile,
          `${config.s3.uploadPrefix}/sales-orders/${orderId}/crm/receiving-kanta-parchi`
        );
      }

      if (
        receivingKantaParchiUrl !== undefined &&
        receivingKantaParchiUrl !== null &&
        typeof receivingKantaParchiUrl !== "string"
      ) {
        return res.status(400).json({
          status: "error",
          message: "Receiving Kanta Parchi URL must be a string.",
        });
      }

      const updatedOrder = await o2dService.updateReceivingDetails(
        orderId,
        documents,
        userId,
        receivingKantaParchiUrl
      );

      return res.status(200).json({
        status: "success",
        message: "Receiving details updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      if (error.message === "Sales order not found") {
        return res.status(404).json({
          status: "error",
          message: "Sales order not found for the provided ID",
        });
      }
      next(error);
    }
  };

  getShareableDocumentLink = async (req, res, next) => {
    try {
      const id = req.query.id || req.params.id;

      // Permanent JWT without expiresIn
      const token = jwt.sign({ orderId: id }, process.env.DOC_SHARE_JWT_SECRET);
      const shareUrl = `${config.frontendUrl}/public/order-documents?token=${token}`;
      return res.json({
        status: "success",
        data: { shareUrl, token },
      });
    } catch (error) {
      next(error);
    }
  };

  getPublicOrderDocuments = async (req, res, next) => {
    try {
      const { token } = req.query;
      if (!token) {
        return res.status(400).json({ status: "error", message: "Token is required." });
      }
      try {
        // 1. Verify signature
        const decoded = jwt.verify(token, process.env.DOC_SHARE_JWT_SECRET);

        // 2. Fetch order documents by decoded.orderId
        const orderDocs = await o2dService.getPublicOrderDocuments(decoded.orderId);
        if (!orderDocs) {
          return res.status(404).json({ status: "error", message: "Order not found." });
        }
        return res.json({
          status: "success",
          data: orderDocs,
        });
      } catch (err) {
        // If token was edited or forged
        return res.status(403).json({
          status: "error",
          message: "Invalid or unauthorized document link.",
        });
      }
    } catch (error) {
      next(error);
    }
  };

  assignToVehicleExecutive = async (req, res, next) => {
    try {
      const { id } = req.body;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.assignToVehicleExecutive(id, userId);
      return res.status(200).json({
        status: "success",
        message: "Vehicle Executive assigned successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  getVehicleExecutiveAssignedData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const order = await o2dService.getVehicleExecutiveAssignedData(userId);
      return res.status(200).json({
        status: "success",
        message: "Vehicle Executive assigned data retrieved successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  getVehicleExecutiveWorkHistory = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const { page, pageSize, search } = req.query;
      const result = await o2dService.getVehicleExecutiveWorkHistory(
        userId,
        page,
        pageSize,
        search
      );
      return res.status(200).json({
        status: "success",
        message: "Vehicle Executive work history retrieved successfully",
        data: result.orders,
        pagination: result.pagination,
      });
    } catch (error) {
      next(error);
    }
  };

  markAsDeliveredByTransportExecutive = async (req, res, next) => {
    try {
      const { id, vehicle_no } = req.body;
      const userId = req.user?.id || null;

      if (!id) {
        return res.status(400).json({
          status: "error",
          message: "id is required.",
        });
      }

      const order = await o2dService.getSaleOrderById(id);
      if (!order) {
        return res.status(404).json({
          status: "error",
          message: `Sales order not found for ID: ${id}`,
        });
      }
      const isDrossOrder =
        String(order.rod_size || "")
          .trim()
          .toLowerCase() === "dross";

      // Files uploaded through multipart/form-data
      const allBundlesFile = req.files?.["all_bundles_image"]?.[0];
      const driverVehicleFile = req.files?.["driver_and_vehicle_number_image"]?.[0];
      const driverLicenseFile = req.files?.["driver_license_image"]?.[0];
      const emptyVehicleFile = req.files?.["empty_vehicle_image"]?.[0]; // <-- 1. EXTRACT FILE

      // Validation stays strictly for mandatory fields only (empty vehicle is NOT checked here)
      if (
        !isDrossOrder &&
        (!String(vehicle_no || "").trim() ||
          !allBundlesFile ||
          !driverVehicleFile ||
          !driverLicenseFile)
      ) {
        return res.status(400).json({
          status: "error",
          message:
            "vehicle_no, all_bundles_image, driver_and_vehicle_number_image, and driver_license_image are required fields.",
        });
      }

      const vehicleData = {};
      if (vehicle_no?.trim()) vehicleData.vehicle_no = vehicle_no.trim();
      if (allBundlesFile) {
        vehicleData.all_bundles_image = await uploadFileToS3(
          allBundlesFile,
          `${config.s3.uploadPrefix}/sales-orders/${id}/transport-executive/all-bundles`
        );
      }
      if (driverVehicleFile) {
        vehicleData.driver_and_vehicle_number_image = await uploadFileToS3(
          driverVehicleFile,
          `${config.s3.uploadPrefix}/sales-orders/${id}/transport-executive/driver-vehicle`
        );
      }
      if (driverLicenseFile) {
        vehicleData.driver_license_image = await uploadFileToS3(
          driverLicenseFile,
          `${config.s3.uploadPrefix}/sales-orders/${id}/transport-executive/driver-license`
        );
      }
      // 2. OPTIONALLY UPLOAD EMPTY VEHICLE TO S3 IF PRESENT
      if (emptyVehicleFile) {
        vehicleData.empty_vehicle_image = await uploadFileToS3(
          emptyVehicleFile,
          `${config.s3.uploadPrefix}/sales-orders/${id}/transport-executive/empty-vehicle`
        );
      }

      // Pass S3 URLs to service
      const updatedOrder = await o2dService.markAsDeliveredByTransportExecutive(id, userId, {
        ...req.body,
        ...vehicleData,
      });

      return res.status(200).json({
        status: "success",
        message: "Delivered by transport executive marked successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  updateBiltyDocument = async (req, res, next) => {
    try {
      const { id, bilty_url } = req.body;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.updateBiltyDocument(id, bilty_url, userId);
      return res.status(200).json({
        status: "success",
        message: "Bilty document updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  updateKantaParchiDocument = async (req, res, next) => {
    try {
      const { id, kanta_parchi_url } = req.body;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.updateKantaParchiDocument(id, kanta_parchi_url, userId);
      return res.status(200).json({
        status: "success",
        message: "Kanta Parchi document updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  assignOrderToInvoiceExecutive = async (req, res, next) => {
    try {
      const { id } = req.body;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.assignOrderToInvoiceExecutive(id, userId);
      return res.status(200).json({
        status: "success",
        message: "Order assigned to invoice executive successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  intimationAndThankYouData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;

      // Assuming orderId and screenshot_url are sent in the request body
      const { orderId, screenshot_url } = req.body;

      if (!orderId) {
        return res.status(400).json({
          status: "error",
          message: "orderId is required",
        });
      }

      // Generate the current UTC timestamp on the server
      const payload = {
        completed_at: new Date().toISOString(),
        screenshot_url: screenshot_url || "",
      };

      const updatedOrder = await o2dService.intimationAndThankYouData(orderId, userId, payload);

      if (!updatedOrder) {
        return res.status(404).json({
          status: "error",
          message: "Order not found, not assigned to you, or already completed.",
        });
      }

      return res.status(200).json({
        status: "success",
        message: "Intimation and thank you data saved successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  updatePaymentInformation = async (req, res, next) => {
    try {
      const { id } = req.body;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.updatePaymentInformation(id, userId, req.body);

      return res.status(200).json({
        status: "success",
        message: "Payment information updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  updateDeliveryAndWeightInformation = async (req, res, next) => {
    try {
      if (
        req.user?.role?.toLowerCase() === "admin" &&
        req.user?.department?.toLowerCase() === "admin"
      ) {
        return res.status(403).json({
          status: "error",
          message: "Admins have read-only access to delivery and weight information.",
        });
      }

      const { id } = req.body;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.updateDeliveryAndWeightInformation(
        id,
        userId,
        req.body
      );

      return res.status(200).json({
        status: "success",
        message: "Delivery and weight information updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  addRemarksToOrder = async (req, res, next) => {
    try {
      const userId = req.user?.id;
      const orderId = req.params.id;

      const result = await o2dService.addRemarksToOrder(orderId, req.body, userId);

      return res.status(200).json({
        status: "success",
        message: "Remark added successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  getRemarksForOrder = async (req, res, next) => {
    try {
      const orderId = req.params.id;

      const remarks = await o2dService.getRemarksForOrder(orderId);

      return res.status(200).json({
        status: "success",
        message: "Remarks fetched successfully",
        data: remarks,
      });
    } catch (error) {
      next(error);
    }
  };

  updateRemarksForOrder = async (req, res, next) => {
    try {
      const userId = req.user?.id;

      const { id, remarkId } = req.params;

      const result = await o2dService.updateRemarksForOrder(id, remarkId, req.body, userId);

      return res.status(200).json({
        status: "success",
        message: "Remark updated successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  deleteRemarksForOrder = async (req, res, next) => {
    try {
      const userId = req.user?.id;

      const { id, remarkId } = req.params;

      await o2dService.deleteRemarksForOrder(id, remarkId, userId);

      return res.status(200).json({
        status: "success",
        message: "Remark deleted successfully",
      });
    } catch (error) {
      next(error);
    }
  };

  getSpecificSaleOrderInformation = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const { id } = req.body;
      const order = await o2dService.getSpecificSaleOrderInformation(userId, id);
      return res.status(200).json({
        status: "success",
        message: "Sale order information retrieved successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  splitOrderIntoMultipleOrders = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const { order_id } = req.body;

      if (!order_id) {
        return res.status(400).json({
          status: "error",
          message: "order_id is required",
        });
      }

      const order = await o2dService.splitOrderIntoMultipleOrders(order_id, userId);

      return res.status(200).json({
        status: "success",
        message: "Sale order information retrieved successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  getInvoiceGenerationRequestData = async (req, res, next) => {
    try {
      const includeMissingDocuments =
        String(req.query.includeMissingDocuments || "").toLowerCase() === "true";
      let userId = req.user?.id || null;
      const role = String(req.user?.role || "")
        .trim()
        .toLowerCase();
      const department = String(req.user?.department || "")
        .trim()
        .toLowerCase();
      const isAccountsSaleOrderExecutive =
        role === "sale order executive" && department === "accounts";
      const canViewAllInvoiceExecutiveTasks =
        (role === "admin" && department === "admin") ||
        (role === "md" && department === "management") ||
        (role === "executive assistant" && department === "admin");
      const includeAllInvoiceExecutives =
        isAccountsSaleOrderExecutive ||
        (includeMissingDocuments && canViewAllInvoiceExecutiveTasks);
      if (!includeAllInvoiceExecutives && userId === 15) {
        userId = 10;
      }
      const order = await o2dService.getInvoiceGenerationRequestData(
        userId,
        includeAllInvoiceExecutives,
        includeMissingDocuments
      );
      return res.status(200).json({
        status: "success",
        message: "Invoice generation request data retrieved successfully",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  updatePoRelated = async (req, res, next) => {
    try {
      const { id, ...po_data } = req.body;
      const userId = req.user?.id || null;

      const updatedOrder = await o2dService.updatePoRelated(id, po_data, userId);

      return res.status(200).json({
        status: "success",
        message: "PO information updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      next(error);
    }
  };

  getOrderPdfs = async (req, res, next) => {
    try {
      const { id } = req.params;
      const pdfs = await o2dService.getOrderPdfs(id);

      if (pdfs === null) {
        return res.status(404).json({
          status: "error",
          message: "Sales order not found",
        });
      }
      return res.status(200).json({
        status: "success",
        data: pdfs,
      });
    } catch (error) {
      next(error);
    }
  };

  // 1. Fetch sales order details by ID
  getSalesOrderById = async (req, res, next) => {
    try {
      const id = req.params.id || req.query.id;

      if (!id) {
        return res.status(400).json({
          status: "error",
          message: "Order ID is required.",
        });
      }

      const order = await o2dService.getSalesOrderById(id);

      if (!order) {
        return res.status(404).json({
          status: "error",
          message: "Sales order not found.",
        });
      }

      return res.status(200).json({
        status: "success",
        data: order,
      });
    } catch (error) {
      next(error);
    }
  };

  // 2. Update editable fields of sales order
  updateSalesOrderDetails = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const {
        orderId,
        rate,
        ex_works_rate,
        freight,
        quantity_mt,
        delivery_date,
        bill_to,
        ship_to,
        dispatch_type,
      } = req.body;

      // Validate required fields
      if (!orderId) {
        return res.status(400).json({
          status: "error",
          message: "orderId is required.",
        });
      }

      if (rate === undefined || rate === null || isNaN(Number(rate))) {
        return res.status(400).json({
          status: "error",
          message: "A valid 'rate' is required.",
        });
      }

      if (!quantity_mt || isNaN(Number(quantity_mt)) || Number(quantity_mt) <= 0) {
        return res.status(400).json({
          status: "error",
          message: "A valid positive 'quantity_mt' is required.",
        });
      }

      if (!delivery_date) {
        return res.status(400).json({
          status: "error",
          message: "'delivery_date' is required.",
        });
      }

      if (!bill_to || !bill_to.trim()) {
        return res.status(400).json({
          status: "error",
          message: "'bill_to' address is required.",
        });
      }

      if (!ship_to || !ship_to.trim()) {
        return res.status(400).json({
          status: "error",
          message: "'ship_to' address is required.",
        });
      }

      const updatePayload = {
        rate: Number(rate),
        ex_works_rate:
          ex_works_rate !== undefined && ex_works_rate !== null ? Number(ex_works_rate) : null,
        freight: freight !== undefined && freight !== null ? Number(freight) : null,
        quantity_mt: Number(quantity_mt),
        delivery_date,
        bill_to: bill_to.trim(),
        ship_to: ship_to.trim(),
        dispatch_type: dispatch_type || null,
      };

      const updatedOrder = await o2dService.updateSalesOrderDetails(orderId, updatePayload, userId);

      return res.status(200).json({
        status: "success",
        message: "Sales order updated successfully",
        data: updatedOrder,
      });
    } catch (error) {
      if (error.message === "Sales order not found") {
        return res.status(404).json({
          status: "error",
          message: "Sales order not found for the provided ID",
        });
      }
      next(error);
    }
  };

  // 1. Submit multiple field changes to update_request_records
  createSalesOrderUpdateRequests = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const { order_id, changes } = req.body;

      if (!order_id) {
        return res.status(400).json({
          status: "error",
          message: "order_id is required.",
        });
      }

      if (!Array.isArray(changes) || changes.length === 0) {
        return res.status(400).json({
          status: "error",
          message: "changes array is required and cannot be empty.",
        });
      }

      // Validate each change object has old_value and new_value
      for (const item of changes) {
        if (
          !item.old_value ||
          typeof item.old_value !== "object" ||
          !item.new_value ||
          typeof item.new_value !== "object"
        ) {
          return res.status(400).json({
            status: "error",
            message: "Each change item must contain valid 'old_value' and 'new_value' objects.",
          });
        }
      }

      const insertedRecords = await o2dService.createSalesOrderUpdateRequests(
        order_id,
        changes,
        userId
      );

      return res.status(201).json({
        status: "success",
        message: `${insertedRecords.length} change request(s) submitted successfully.`,
        data: insertedRecords,
      });
    } catch (error) {
      if (error.message === "Sales order not found") {
        return res.status(404).json({
          status: "error",
          message: "Sales order not found for the provided ID",
        });
      }
      next(error);
    }
  };

  // 2. Get update request records / history for an order
  getSalesOrderUpdateHistory = async (req, res, next) => {
    try {
      const orderId = req.params.orderId || req.query.orderId;

      if (!orderId) {
        return res.status(400).json({
          status: "error",
          message: "orderId is required.",
        });
      }

      const history = await o2dService.getSalesOrderUpdateHistory(orderId);

      return res.status(200).json({
        status: "success",
        data: history,
      });
    } catch (error) {
      next(error);
    }
  };

  // 1. Fetch all update requests for Sales Team Lead
  getAllOrderUpdateRequests = async (req, res, next) => {
    try {
      const { view, page, pageSize, search } = req.query;
      const result = await o2dService.getAllOrderUpdateRequests(view, page, pageSize, search);
      return res.status(200).json({
        status: "success",
        data: view === "history" || view === "pending" ? result.records : result,
        ...(view === "pending" && { counts: result.counts }),
        ...(view === "history" && { pagination: result.pagination }),
      });
    } catch (error) {
      next(error);
    }
  };

  getAssignedDeliveryAndWeightByCRM = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      // const isAdmin =
      //   req.user?.role?.toLowerCase() === "admin" &&
      //   req.user?.department?.toLowerCase() === "admin";
      const role = req.user?.role?.trim().toLowerCase();
      const department = req.user?.department?.trim().toLowerCase();

      const canViewAll =
        (role === "admin" && department === "admin") ||
        (role === "executive assistant" && department === "admin") ||
        (role === "md" && department === "management");
      const { page, pageSize, search, deliveryStatus, settlement } = req.query;
      const result = await o2dService.getAssignedDeliveryAndWeightByCRM(
        userId,
        page,
        pageSize,
        search,
        deliveryStatus,
        settlement,
        // isAdmin
        canViewAll
      );
      return res.status(200).json({
        status: "success",
        message: "Delivery and weight orders fetched successfully",
        data: result.orders,
        pagination: result.pagination,
      });
    } catch (error) {
      next(error);
    }
  };

  createPartialSalesOrder = async (req, res, next) => {
    try {
      const { orderId } = req.params;
      const { quantity_mt } = req.body;

      const previousOrderId = Number(orderId);
      const parsedQuantity = Number(quantity_mt);

      if (!Number.isSafeInteger(previousOrderId) || previousOrderId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "Valid sales order ID is required",
        });
      }

      if (!parsedQuantity || isNaN(parsedQuantity) || parsedQuantity <= 0) {
        return res.status(400).json({
          status: "error",
          message: "Valid partial quantity (quantity_mt) is required and must be greater than 0",
        });
      }

      const result = await o2dService.createPartialSalesOrder(previousOrderId, parsedQuantity);

      if (result?.error === "NOT_FOUND") {
        return res.status(404).json({
          status: "error",
          message: result.message,
        });
      }

      if (result?.error === "INVALID_QUANTITY") {
        return res.status(400).json({
          status: "error",
          message: result.message,
        });
      }

      return res.status(201).json({
        status: "success",
        message: "Partial sales order created successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  getQualityUncheckedData = async (req, res, next) => {
    try {
      const userId = req.user?.id || null;
      const isAdmin =
        req.user?.role?.toLowerCase() === "admin" &&
        req.user?.department?.toLowerCase() === "admin";
      const { page, pageSize, search } = req.query;

      const result = await o2dService.getQualityUncheckedData(
        userId,
        page,
        pageSize,
        isAdmin,
        search
      );

      return res.status(200).json({
        status: "success",
        message: "Quality Unchecked Data retrieved successfully",
        data: result.orders,
        pagination: result.pagination,
      });
    } catch (error) {
      next(error);
    }
  };

  // 2. Approve or Reject an update request
  reviewOrderUpdateRequest = async (req, res, next) => {
    try {
      console.log("djcjd,", req.body);
      const reviewerId = req.user?.id || null;
      const { record_id, action } = req.body;

      if (!record_id) {
        return res.status(400).json({
          status: "error",
          message: "record_id is required.",
        });
      }

      if (!["Approved", "Rejected"].includes(action)) {
        return res.status(400).json({
          status: "error",
          message: "action must be either 'Approved' or 'Rejected'.",
        });
      }

      const result = await o2dService.reviewOrderUpdateRequest(record_id, action, reviewerId);

      return res.status(200).json({
        status: "success",
        message: `Change request #${record_id} was ${action.toLowerCase()} successfully.`,
        data: result,
      });
    } catch (error) {
      if (error.message === "Update request not found or already reviewed") {
        return res.status(404).json({
          status: "error",
          message: error.message,
        });
      }
      next(error);
    }
  };

  // CRM Weekly Report Controllers

  getCrmPendingDispatchData = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (department !== "admin" || !["admin", "executive assistant"].includes(role)) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const { startDate = null, endDate = null } = req.query;

      const result = await o2dService.getCrmPendingDispatchData(startDate, endDate);

      return res.status(200).json({
        status: "success",
        message: "CRM pending dispatch data fetched successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmDelayDispatchDataThisWeek = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (department !== "admin" || !["admin", "executive assistant"].includes(role)) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const { startDate, endDate } = req.query;

      const result = await o2dService.getCrmDelayDispatchDataThisWeek(startDate, endDate);

      return res.status(200).json({
        status: "success",
        message: "CRM delay dispatch data fetched successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmDelayDispatchBacklogDataThisWeek = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (department !== "admin" || !["admin", "executive assistant"].includes(role)) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const { startDate, endDate } = req.query;

      const result = await o2dService.getCrmDelayDispatchBacklogDataThisWeek(startDate, endDate);

      return res.status(200).json({
        status: "success",
        message: "CRM delay dispatch data fetched successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmPendingPaymentsData = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (department !== "admin" || !["admin", "executive assistant"].includes(role)) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const result = await o2dService.getCrmPendingPaymentsData();

      return res.status(200).json({
        status: "success",
        message: "CRM pending payments data fetched successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmPaymentsDelayDataThisWeek = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (department !== "admin" || !["admin", "executive assistant"].includes(role)) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const { startDate, endDate } = req.query;
      const result = await o2dService.getCrmPaymentsDelayDataThisWeek(startDate, endDate);

      return res.status(200).json({
        status: "success",
        message: "CRM payments delay data fetched successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmComplaintsDataThisWeek = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (department !== "admin" || !["admin", "executive assistant"].includes(role)) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const { startDate, endDate } = req.query;
      const result = await o2dService.getCrmComplaintsDataThisWeek(startDate, endDate);

      return res.status(200).json({
        status: "success",
        message: "CRM complaints data fetched successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmReplacementsDataThisWeek = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (department !== "admin" || !["admin", "executive assistant"].includes(role)) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const { startDate, endDate } = req.query;
      const result = await o2dService.getCrmReplacementsDataThisWeek(startDate, endDate);

      return res.status(200).json({
        status: "success",
        message: "CRM replacements data fetched successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  // CRM Weekly Report Controllers End

  // getCrmKpiTotalDispatchPlanByDate = async (req, res, next) => {
  //   try {
  //     const role = req.user?.role?.toLowerCase();
  //     const department = req.user?.department?.toLowerCase();

  //     if (department !== "admin" || !["admin", "executive assistant"].includes(role)) {
  //       return res.status(403).json({
  //         status: "fail",
  //         message: "Admin access required",
  //       });
  //     }

  //     const data = await o2dService.getCrmKpiTotalDispatchPlanByDate();

  //     return res.status(200).json({
  //       status: "success",
  //       message: "Total Dispatch plan retrieved successfully",
  //       data,
  //     });
  //   } catch (error) {
  //     next(error);
  //   }
  // };

  saveCrmKpiMonthlyValues = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (department !== "admin" || !["admin", "executive assistant"].includes(role)) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const data = await o2dService.saveCrmKpiMonthlyValues(req.body?.values);

      return res.status(200).json({
        status: "success",
        message: "Monthly KPI values saved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  getCrmKpiTotalDispatchPlanByDate = async (req, res, next) => {
    try {
      const role = req.user?.role?.toLowerCase();
      const department = req.user?.department?.toLowerCase();

      // if (
      //   department !== "admin" ||
      //   !["admin", "executive assistant", "management"].includes(role)
      // ) {
      const isAdminOrExecutiveAssistant =
        department === "admin" && ["admin", "executive assistant"].includes(role);

      const isMdManagement = role === "md" && department === "management";

      if (!isAdminOrExecutiveAssistant && !isMdManagement) {
        return res.status(403).json({
          status: "fail",
          message: "Admin access required",
        });
      }

      const { startDate = null, endDate = null } = req.query;

      const data = await o2dService.getCrmKpiTotalDispatchPlanByDate(startDate, endDate);

      return res.status(200).json({
        status: "success",
        message: "Total Dispatch plan retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  // 1. GET /api/v1/o2d/get-client-weekly-dashboard?weekStart=2026-11-30&category=A+
  getClientWeeklyDashboard = async (req, res, next) => {
    try {
      const { weekStart, category } = req.query;

      if (weekStart && !isValidDateString(weekStart)) {
        return res.status(400).json({
          status: "error",
          message: "weekStart must be in YYYY-MM-DD format",
        });
      }

      const data = await o2dService.getClientWeeklyDashboard({
        weekStart: weekStart || null,
        category: category ? String(category).trim().toUpperCase() : null,
      });

      return res.status(200).json({
        status: "success",
        message: "Client weekly dashboard retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  // 2. PUT /api/v1/o2d/upsert-client-weekly-plan
  // Body: { customer_id, week_start, planned_qty_mt?, note?: { period_start, period_end, strategy?, comments? } }
  upsertClientWeeklyPlan = async (req, res, next) => {
    try {
      const { customer_id, week_start, planned_qty_mt, note } = req.body;
      const userId = req.user?.id || null;

      const customerId = Number(customer_id);
      if (!Number.isInteger(customerId) || customerId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "customer_id must be a positive integer",
        });
      }

      if (!isValidDateString(week_start)) {
        return res.status(400).json({
          status: "error",
          message: "week_start is required in YYYY-MM-DD format",
        });
      }

      const hasPlanQty = planned_qty_mt !== undefined && planned_qty_mt !== null;
      if (hasPlanQty) {
        const qty = Number(planned_qty_mt);
        if (Number.isNaN(qty) || qty < 0) {
          return res.status(400).json({
            status: "error",
            message: "planned_qty_mt must be a non-negative number",
          });
        }
      }

      let normalizedNote = null;
      if (note !== undefined && note !== null) {
        const { period_start, period_end, strategy = "", comments = "" } = note;

        if (!isValidDateString(period_start) || !isValidDateString(period_end)) {
          return res.status(400).json({
            status: "error",
            message: "note.period_start and note.period_end must be in YYYY-MM-DD format",
          });
        }

        if (period_start > period_end) {
          return res.status(400).json({
            status: "error",
            message: "note.period_start cannot be after note.period_end",
          });
        }

        normalizedNote = {
          period_start,
          period_end,
          strategy: String(strategy ?? ""),
          comments: String(comments ?? ""),
        };
      }

      if (!hasPlanQty && !normalizedNote) {
        return res.status(400).json({
          status: "error",
          message: "Provide planned_qty_mt, note, or both",
        });
      }

      const data = await o2dService.upsertClientWeeklyPlan({
        customerId,
        weekStart: week_start,
        plannedQtyMt: hasPlanQty ? Number(planned_qty_mt) : null,
        note: normalizedNote,
        userId,
      });

      return res.status(200).json({
        status: "success",
        message: "Client weekly plan saved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  // 3. PUT /api/v1/o2d/upsert-weekly-followup-column
  // Body: { week_start, period_start, period_end, is_visible }
  upsertWeeklyFollowupColumn = async (req, res, next) => {
    try {
      const { week_start, period_start, period_end, is_visible } = req.body;
      const userId = req.user?.id || null;

      if (!isValidDateString(week_start)) {
        return res.status(400).json({
          status: "error",
          message: "week_start is required in YYYY-MM-DD format",
        });
      }

      if (!isValidDateString(period_start) || !isValidDateString(period_end)) {
        return res.status(400).json({
          status: "error",
          message: "period_start and period_end must be in YYYY-MM-DD format",
        });
      }

      if (period_start > period_end) {
        return res.status(400).json({
          status: "error",
          message: "period_start cannot be after period_end",
        });
      }

      if (typeof is_visible !== "boolean") {
        return res.status(400).json({
          status: "error",
          message: "is_visible must be a boolean",
        });
      }

      const data = await o2dService.upsertWeeklyFollowupColumn({
        weekStart: week_start,
        periodStart: period_start,
        periodEnd: period_end,
        isVisible: is_visible,
        userId,
      });

      return res.status(200).json({
        status: "success",
        message: "Weekly follow-up column visibility updated successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  // 4. PUT /api/v1/o2d/bulk-upsert-client-weekly-plans
  // Body: { items: [{ customer_id, week_start, planned_qty_mt?, notes?: [{ period_start, period_end, strategy, comments, is_visible? }] }] }
  bulkUpsertClientWeeklyPlans = async (req, res, next) => {
    try {
      const { items } = req.body;
      const userId = req.user?.id || null;

      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({
          status: "error",
          message: "items must be a non-empty array",
        });
      }

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (!Number.isInteger(Number(item.customer_id)) || Number(item.customer_id) <= 0) {
          return res.status(400).json({
            status: "error",
            message: `items[${i}].customer_id must be a positive integer`,
          });
        }
        if (!isValidDateString(item.week_start)) {
          return res.status(400).json({
            status: "error",
            message: `items[${i}].week_start must be in YYYY-MM-DD format`,
          });
        }
        if (item.planned_qty_mt !== undefined && item.planned_qty_mt !== null) {
          const qty = Number(item.planned_qty_mt);
          if (Number.isNaN(qty) || qty < 0) {
            return res.status(400).json({
              status: "error",
              message: `items[${i}].planned_qty_mt must be a non-negative number`,
            });
          }
        }
        if (Array.isArray(item.notes)) {
          for (const n of item.notes) {
            if (
              !isValidDateString(n.period_start) ||
              !isValidDateString(n.period_end) ||
              n.period_start > n.period_end
            ) {
              return res.status(400).json({
                status: "error",
                message: `items[${i}].notes contains an invalid period_start/period_end range`,
              });
            }
          }
        }
      }

      const data = await o2dService.bulkUpsertClientWeeklyPlans({ items, userId });

      return res.status(200).json({
        status: "success",
        message: "Client weekly plans bulk saved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  // GET /api/v1/o2d/get-weekly-followup-history?weekStart=YYYY-MM-DD (optional)
  getWeeklyFollowupHistory = async (req, res, next) => {
    try {
      const { weekStart } = req.query;

      if (weekStart && !isValidDateString(weekStart)) {
        return res.status(400).json({
          status: "error",
          message: "weekStart must be in YYYY-MM-DD format",
        });
      }

      const data = await o2dService.getWeeklyFollowupHistory({
        weekStart: weekStart || null,
      });

      return res.status(200).json({
        status: "success",
        message: "Weekly follow-up history retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  // 5. GET /api/v1/o2d/get-client-followup-history/:customerId
  getClientFollowupHistory = async (req, res, next) => {
    try {
      const customerId = Number(req.params.customerId);
      if (!Number.isInteger(customerId) || customerId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "customerId must be a positive integer",
        });
      }

      const data = await o2dService.getClientFollowupHistory({ customerId });

      return res.status(200).json({
        status: "success",
        message: "Client follow-up history retrieved successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  // 6. PATCH /api/v1/o2d/update-customer-category/:customerId
  updateCustomerCategory = async (req, res, next) => {
    try {
      const customerId = Number(req.params.customerId);
      if (!Number.isInteger(customerId) || customerId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "customerId must be a positive integer",
        });
      }

      const rawCategory = req.body?.category;
      const normalizedCategory =
        rawCategory === null || rawCategory === ""
          ? null
          : String(rawCategory).trim().toUpperCase();

      if (normalizedCategory !== null && !ALLOWED_CATEGORIES.has(normalizedCategory)) {
        return res.status(400).json({
          status: "error",
          message: "category must be one of A+, A, B, C, REVIVAL, or null",
        });
      }

      const data = await o2dService.updateCustomerCategory({
        customerId,
        category: normalizedCategory,
      });

      if (!data) {
        return res.status(404).json({
          status: "error",
          message: "Customer not found",
        });
      }

      return res.status(200).json({
        status: "success",
        message: "Customer category updated successfully",
        data,
      });
    } catch (error) {
      next(error);
    }
  };

  getSalesOrdersSummary = async (req, res, next) => {
    try {
      const DEFAULT_PAGE_SIZE = 25;
      const MIN_PAGE_SIZE = 25;
      const MAX_PAGE_SIZE = 100;

      const page = req.query.page === undefined ? 1 : Number(req.query.page);
      const pageSize =
        req.query.pageSize === undefined ? DEFAULT_PAGE_SIZE : Number(req.query.pageSize);

      if (!Number.isInteger(page) || page < 1) {
        return res.status(400).json({
          status: "error",
          message: "page must be a positive integer",
        });
      }

      if (!Number.isInteger(pageSize) || pageSize < MIN_PAGE_SIZE || pageSize > MAX_PAGE_SIZE) {
        return res.status(400).json({
          status: "error",
          message: `pageSize must be an integer between ${MIN_PAGE_SIZE} and ${MAX_PAGE_SIZE}`,
        });
      }

      const { rows, total } = await o2dService.getSalesOrdersSummary({ page, pageSize });
      const totalPages = Math.ceil(total / pageSize);

      return res.status(200).json({
        status: "success",
        message: "Sales orders fetched successfully",
        data: rows,
        pagination: {
          page,
          pageSize,
          total,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
        },
      });
    } catch (error) {
      next(error);
    }
  };

  getCreditDebitNotesSummary = async (req, res, next) => {
    try {
      const DEFAULT_PAGE_SIZE = 25;
      const MIN_PAGE_SIZE = 25;
      const MAX_PAGE_SIZE = 100;

      const isValidDate = (s) =>
        typeof s === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(s) &&
        !Number.isNaN(Date.parse(s)) &&
        new Date(s).toISOString().slice(0, 10) === s; // rejects things like 2026-02-31

      const { startDate, endDate } = req.query;

      if (!startDate || !endDate) {
        return res.status(400).json({
          status: "error",
          message: "startDate and endDate are required",
        });
      }

      if (!isValidDate(startDate) || !isValidDate(endDate)) {
        return res.status(400).json({
          status: "error",
          message: "startDate and endDate must be valid dates in YYYY-MM-DD format",
        });
      }

      if (startDate > endDate) {
        return res.status(400).json({
          status: "error",
          message: "startDate cannot be after endDate",
        });
      }

      const page = req.query.page === undefined ? 1 : Number(req.query.page);
      const pageSize =
        req.query.pageSize === undefined ? DEFAULT_PAGE_SIZE : Number(req.query.pageSize);

      if (!Number.isInteger(page) || page < 1) {
        return res.status(400).json({
          status: "error",
          message: "page must be a positive integer",
        });
      }

      if (!Number.isInteger(pageSize) || pageSize < MIN_PAGE_SIZE || pageSize > MAX_PAGE_SIZE) {
        return res.status(400).json({
          status: "error",
          message: `pageSize must be an integer between ${MIN_PAGE_SIZE} and ${MAX_PAGE_SIZE}`,
        });
      }

      const { rows, total } = await o2dService.getCreditDebitNotesSummary({
        startDate,
        endDate,
        page,
        pageSize,
      });
      const totalPages = Math.ceil(total / pageSize);

      return res.status(200).json({
        status: "success",
        message: "Credit/Debit notes fetched successfully",
        data: rows,
        pagination: {
          page,
          pageSize,
          total,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
        },
      });
    } catch (error) {
      next(error);
    }
  };
}

export default new O2dController();
