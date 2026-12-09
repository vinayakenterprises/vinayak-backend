import fs from "fs";
import path from "path";

const FILE = path.join(process.cwd(), "data", "hidden-rows.json");

export const ALLOWED_TABLES = [
  "pending_dispatch",
  "delayed_dispatch",
  "pending_payments",
  "delayed_payments",
  "open_complaints",
  "closed_complaints",
  "material_returns",
];

const readFile = () => (fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : {});

const writeFile = (data) => {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(data));
  fs.renameSync(`${FILE}.tmp`, FILE);
};

export const getHiddenRows = () => readFile();

export const updateHiddenRows = ({ tableId, rowKey, hidden }) => {
  const data = readFile();
  const keys = new Set(data[tableId]);

  if (!rowKey)
    keys.clear(); // unhide all
  else if (hidden) keys.add(rowKey);
  else keys.delete(rowKey);

  data[tableId] = [...keys];
  writeFile(data);
  return data;
};
