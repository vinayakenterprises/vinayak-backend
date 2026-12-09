import { ALLOWED_TABLES, getHiddenRows, updateHiddenRows } from "../services/hiddenRows.service.js";

export const getHiddenRowsController = (req, res) => {
  try {
    res.json({ status: "success", data: getHiddenRows() });
  } catch (error) {
    console.error("getHiddenRows error:", error);
    res.status(500).json({ status: "error", message: "Hidden rows load nahi hui." });
  }
};

export const updateHiddenRowsController = (req, res) => {
  try {
    const { tableId, rowKey, hidden } = req.body;

    if (!ALLOWED_TABLES.includes(tableId)) {
      return res.status(400).json({ status: "error", message: "Invalid tableId." });
    }

    const data = updateHiddenRows({ tableId, rowKey, hidden });
    res.json({ status: "success", data });
  } catch (error) {
    console.error("updateHiddenRows error:", error);
    res.status(500).json({ status: "error", message: "Hidden rows save nahi hui." });
  }
};
