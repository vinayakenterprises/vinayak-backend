import fs from "fs";
import path from "path";
import crypto from "crypto";
import { ALLOWED_TABLES } from "./hiddenRows.service.js";

const FILE = path.join(process.cwd(), "data", "manual-entries.json");

// Only these fields are saved. Anything else in the request body is ignored.
const TEXT_FIELDS = [
  "orderId",
  "vendorName",
  "so",
  "invoiceNo",
  "delayReason",
  "status",
  "tatStatus",
  "issueDetails",
  "picLinks",
];
const DATE_FIELDS = ["plannedDate", "actualDate"]; // stored as "YYYY-MM-DD"
const NUMBER_FIELDS = ["qty", "replacedQty", "delayDays", "balanceAmount"];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class ManualEntryError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "ManualEntryError";
    this.statusCode = statusCode;
  }
}

const readFile = () => (fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : {});

const writeFile = (data) => {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(data, null, 2));
  fs.renameSync(`${FILE}.tmp`, FILE);
};

// Picks allowed fields from the input and validates their types.
const cleanFields = (input = {}) => {
  const out = {};

  for (const key of TEXT_FIELDS) {
    if (key in input)
      out[key] = String(input[key] ?? "")
        .trim()
        .slice(0, 2000);
  }

  for (const key of DATE_FIELDS) {
    if (key in input) {
      const value = String(input[key] ?? "").trim();
      if (value && !DATE_RE.test(value)) {
        throw new ManualEntryError(`${key} YYYY-MM-DD format mein hona chahiye.`);
      }
      out[key] = value;
    }
  }

  for (const key of NUMBER_FIELDS) {
    if (key in input) {
      const raw = input[key];
      if (raw === "" || raw === null || raw === undefined) {
        out[key] = null;
        continue;
      }
      const num = Number(raw);
      if (!Number.isFinite(num)) throw new ManualEntryError(`${key} number hona chahiye.`);
      out[key] = num;
    }
  }

  return out;
};

const checkRequired = (entry) => {
  if (!entry.vendorName) throw new ManualEntryError("Vendor / Client name zaroori hai.");
  if (!entry.plannedDate) throw new ManualEntryError("Planned date zaroori hai.");
};

const findEntry = (data, id) => {
  for (const tableId of Object.keys(data)) {
    const index = (data[tableId] || []).findIndex((entry) => entry.id === id);
    if (index !== -1) return { tableId, index };
  }
  throw new ManualEntryError("Entry nahi mili.", 404);
};

export const getManualEntries = () => readFile();

export const createManualEntry = ({ tableId, entry, userId }) => {
  if (!ALLOWED_TABLES.includes(tableId)) throw new ManualEntryError("Invalid tableId.");

  const fields = cleanFields(entry);
  checkRequired(fields);

  const now = new Date().toISOString();
  const newEntry = {
    ...fields,
    id: `manual-${crypto.randomUUID()}`,
    isManual: true,
    createdAt: now,
    createdBy: userId ?? null,
    updatedAt: now,
    updatedBy: userId ?? null,
  };

  const data = readFile();
  data[tableId] = [...(data[tableId] || []), newEntry];
  writeFile(data);
  return data;
};

export const updateManualEntry = ({ id, changes, userId }) => {
  const data = readFile();
  const { tableId, index } = findEntry(data, id);

  const updated = {
    ...data[tableId][index],
    ...cleanFields(changes),
    updatedAt: new Date().toISOString(),
    updatedBy: userId ?? null,
  };
  checkRequired(updated);

  data[tableId][index] = updated;
  writeFile(data);
  return data;
};

export const deleteManualEntry = ({ id }) => {
  const data = readFile();
  const { tableId, index } = findEntry(data, id);

  data[tableId].splice(index, 1);
  writeFile(data);
  return data;
};
