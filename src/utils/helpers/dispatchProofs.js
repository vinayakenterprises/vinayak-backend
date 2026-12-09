// Vendor dispatch proofs - shared by normal dispatch and replacement dispatch.
// Both save the same shape into material_received_information.geo_tagged_images.dispatch_info.proofs:
// { kanta_parchi, invoice, e_way_bill, bilty, driver_photos: [], loading_photos: [] }

import uploadFileToS3 from "./uploadSOToS3.js";

export const MAX_DISPATCH_PHOTOS = 10;

// Multer field definitions for the dispatch form (spread into upload.fields([...]))
export const DISPATCH_PROOF_FIELDS = [
  { name: "kanta_parchi", maxCount: 1 },
  { name: "invoice", maxCount: 1 },
  { name: "e_way_bill", maxCount: 1 },
  { name: "bilty", maxCount: 1 },
  { name: "driver_photos", maxCount: MAX_DISPATCH_PHOTOS },
  { name: "loading_photos", maxCount: MAX_DISPATCH_PHOTOS },
];

const isPdf = (file) =>
  file.mimetype === "application/pdf" || file.originalname?.toLowerCase().endsWith(".pdf");

const isImage = (file) =>
  String(file.mimetype || "").startsWith("image/") ||
  /\.(jpe?g|png|webp|heic|heif|gif|bmp)$/i.test(file.originalname || "");

/**
 * Checks the dispatch proof files. Returns an error message, or null when they are valid.
 */
export const validateDispatchProofFiles = (files = {}) => {
  const kantaParchi = files.kanta_parchi?.[0];
  const invoice = files.invoice?.[0];
  const eWayBill = files.e_way_bill?.[0];
  const bilty = files.bilty?.[0];
  const driverPhotos = files.driver_photos || [];
  const loadingPhotos = files.loading_photos || [];

  const missing = [];
  if (!kantaParchi) missing.push("Kanta Parchi");
  if (!invoice) missing.push("Invoice");
  if (!eWayBill) missing.push("E-way Bill");
  if (!bilty) missing.push("Bilty");
  if (driverPhotos.length === 0) missing.push("Driver Photos");
  if (loadingPhotos.length === 0) missing.push("Loading Photos");
  if (missing.length > 0) {
    return `Required dispatch proofs missing: ${missing.join(", ")}`;
  }

  if (!isPdf(kantaParchi) && !isImage(kantaParchi)) {
    return "Kanta Parchi must be an image or a PDF";
  }
  if (!isPdf(invoice)) return "Invoice must be a PDF";
  if (!isPdf(eWayBill)) return "E-way Bill must be a PDF";
  if (!isPdf(bilty)) return "Bilty must be a PDF";
  if (!driverPhotos.every(isImage)) return "Driver Photos must be images";
  if (!loadingPhotos.every(isImage)) return "Loading Photos must be images";

  return null;
};

/**
 * Uploads validated dispatch proof files to S3 under basePath and returns the proofs object.
 */
export const uploadDispatchProofs = async (files, basePath) => {
  const [kantaParchi, invoice, eWayBill, bilty, driverPhotos, loadingPhotos] = await Promise.all([
    uploadFileToS3(files.kanta_parchi[0], `${basePath}/kanta-parchi`),
    uploadFileToS3(files.invoice[0], `${basePath}/invoice`),
    uploadFileToS3(files.e_way_bill[0], `${basePath}/e-way-bill`),
    uploadFileToS3(files.bilty[0], `${basePath}/bilty`),
    Promise.all(files.driver_photos.map((f) => uploadFileToS3(f, `${basePath}/driver-photos`))),
    Promise.all(files.loading_photos.map((f) => uploadFileToS3(f, `${basePath}/loading-photos`))),
  ]);

  return {
    kanta_parchi: kantaParchi,
    invoice,
    e_way_bill: eWayBill,
    bilty,
    driver_photos: driverPhotos,
    loading_photos: loadingPhotos,
  };
};
