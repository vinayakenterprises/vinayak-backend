import {
  ManualEntryError,
  createManualEntry,
  deleteManualEntry,
  getManualEntries,
  updateManualEntry,
} from "../services/manualEntries.service.js";

const userIdOf = (req) => req.user?.id ?? req.user?.userId ?? null;

const handleError = (res, error, label, fallbackMessage) => {
  if (error instanceof ManualEntryError) {
    return res.status(error.statusCode).json({ status: "error", message: error.message });
  }
  console.error(`${label} error:`, error);
  return res.status(500).json({ status: "error", message: fallbackMessage });
};

// GET /  ->  { status, data: { [tableId]: Entry[] } }
export const getManualEntriesController = (req, res) => {
  try {
    res.json({ status: "success", data: getManualEntries() });
  } catch (error) {
    handleError(res, error, "getManualEntries", "Entries load nahi hui.");
  }
};

// POST /  body: { tableId, entry: { vendorName, plannedDate, ... } }
export const createManualEntryController = (req, res) => {
  try {
    const { tableId, entry } = req.body || {};
    const data = createManualEntry({ tableId, entry, userId: userIdOf(req) });
    res.status(201).json({ status: "success", data });
  } catch (error) {
    handleError(res, error, "createManualEntry", "Entry save nahi hui.");
  }
};

// PUT /:id  body: { changes: { ...fields } }
export const updateManualEntryController = (req, res) => {
  try {
    const data = updateManualEntry({
      id: req.params.id,
      changes: req.body?.changes,
      userId: userIdOf(req),
    });
    res.json({ status: "success", data });
  } catch (error) {
    handleError(res, error, "updateManualEntry", "Entry update nahi hui.");
  }
};

// DELETE /:id
export const deleteManualEntryController = (req, res) => {
  try {
    const data = deleteManualEntry({ id: req.params.id });
    res.json({ status: "success", data });
  } catch (error) {
    handleError(res, error, "deleteManualEntry", "Entry delete nahi hui.");
  }
};
