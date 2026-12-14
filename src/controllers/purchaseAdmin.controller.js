import purchaseAdminService from "../services/purchaseAdmin.service.js";

// Same users who get the Admin dashboard in the frontend (App.jsx)
export const ADMIN_ACCESS = [
  { role: "admin", department: "admin" },
  { role: "md", department: "management" },
  { role: "executive assistant", department: "admin" },
];
// Purchase Executive: the Purchase Orders and Material Receiving tabs of their console
export const PURCHASE_EXECUTIVE_ACCESS = [{ role: "purchase executive", department: "purchase" }];

class PurchaseAdminController {
  // Middleware factory: only the given role + department pairs may read purchase reporting
  requireRoles =
    (...accessLists) =>
    (req, res, next) => {
      const role = String(req.user?.role || "").toLowerCase();
      const department = String(req.user?.department || "").toLowerCase();
      const allowed = accessLists
        .flat()
        .some((a) => a.role === role && a.department === department);
      if (!allowed) {
        return res
          .status(403)
          .json({ status: "fail", message: "You do not have access to this report" });
      }
      return next();
    };

  // Admin / MD only
  requireAdmin = this.requireRoles(ADMIN_ACCESS);

  getFilterOptions = async (req, res, next) => {
    try {
      const data = await purchaseAdminService.getFilterOptions();
      return res.status(200).json({ status: "success", data });
    } catch (error) {
      next(error);
    }
  };

  getOverview = async (req, res, next) => {
    try {
      const data = await purchaseAdminService.getOverview(req.query || {});
      return res.status(200).json({ status: "success", data });
    } catch (error) {
      next(error);
    }
  };

  getTatInputs = async (req, res, next) => {
    try {
      const data = await purchaseAdminService.getTatInputs(req.query || {});
      return res.status(200).json({ status: "success", data });
    } catch (error) {
      next(error);
    }
  };

  // Uploaded documents of a PO (?purchase_id=) or one receipt (?receipt_id=)
  getDocuments = async (req, res, next) => {
    try {
      const data = await purchaseAdminService.getDocuments(req.query || {});
      return res.status(200).json({ status: "success", data });
    } catch (error) {
      next(error);
    }
  };

  // Wraps a paged list service method in the standard response shape
  list = (method) => async (req, res, next) => {
    try {
      const result = await purchaseAdminService[method](req.query || {});
      return res.status(200).json({ status: "success", ...result });
    } catch (error) {
      next(error);
    }
  };

  getPurchaseOrders = this.list("getPurchaseOrders");
  getMaterialReceipts = this.list("getMaterialReceipts");
  getReplacements = this.list("getReplacements");
  getTallyReceipts = this.list("getTallyReceipts");
  getVendorPerformance = this.list("getVendorPerformance");
}

export default new PurchaseAdminController();
