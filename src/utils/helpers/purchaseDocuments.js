// Every uploaded document of a PO and its receipts, gathered from the places each workflow
// step stores them (including older keys), for the Admin "Documents" popup.
//
//   PO                    purchases.accounts_info.po_information_from_tally.pdf_url
//   Vendor dispatch       geo_tagged_images.dispatch_info.proofs (normal + replacement)
//                         older rows: geo_tagged_images.*_url, documents.client_invoice,
//                         replacement_material_information.dispatch_info.proofs
//   In-house receiving    documents.receiving_proofs (normal),
//                         replacement_material_information.inhouse_replacement_info.proofs
//   Quality               quality_information.quality_report_pdf
//   Tally                 purchase_details_tally.cn_dn_details.cn_dn_document_url (or top level)

const asObject = (value) => {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
};

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp|heic|heif)(\?|#|$)/i;
const PDF_EXT = /\.pdf(\?|#|$)/i;

const fileType = (url) => (IMAGE_EXT.test(url) ? "image" : PDF_EXT.test(url) ? "pdf" : "file");

const isUrl = (value) => typeof value === "string" && /^https?:\/\//i.test(value.trim());

/** Builds one stage's items from [label, value] pairs; arrays become "Label 1", "Label 2"... */
const buildItems = (entries) => {
  const items = [];
  const seen = new Set();
  const push = (label, url) => {
    const clean = url.trim();
    if (seen.has(clean)) return; // the same file kept in two places is listed once
    seen.add(clean);
    items.push({ label, url: clean, type: fileType(clean) });
  };
  entries.forEach(([label, value]) => {
    if (Array.isArray(value)) {
      const urls = value.filter(isUrl);
      urls.forEach((url, i) => push(urls.length > 1 ? `${label} ${i + 1}` : label, url));
    } else if (isUrl(value)) {
      push(label, value);
    }
  });
  return items;
};

const dispatchEntries = (proofs = {}) => [
  ["Kanta Parchi", proofs.kanta_parchi],
  ["Invoice", proofs.invoice],
  ["E-way Bill", proofs.e_way_bill],
  ["Bilty", proofs.bilty],
  ["Driver Photo", proofs.driver_photos],
  ["Loading Photo", proofs.loading_photos],
];

/** Documents of one receipt row, as [{ stage, items: [{ label, url, type }] }] (empty stages left out) */
export const collectReceiptDocuments = (row) => {
  const geo = asObject(row.geo_tagged_images);
  const documents = asObject(row.documents);
  const replacementInfo = asObject(row.replacement_material_information);
  const quality = asObject(row.quality_information);
  const tally = asObject(row.purchase_details_tally);

  const dispatchProofs = asObject(asObject(geo.dispatch_info).proofs);
  const legacyReplacementDispatch = asObject(asObject(replacementInfo.dispatch_info).proofs);
  const receivingProofs = asObject(documents.receiving_proofs);
  const replacementInhouse = asObject(asObject(replacementInfo.inhouse_replacement_info).proofs);
  const cnDn = asObject(tally.cn_dn_details);

  const stages = [
    {
      stage: "Vendor Dispatch",
      items: buildItems([
        ...dispatchEntries(dispatchProofs),
        ...dispatchEntries(legacyReplacementDispatch),
        // Older dispatch form
        ["Kanta Parchi", geo.kanta_parchi_url],
        ["Driver Photo", geo.driver_photo_url],
        ["Loaded Vehicle Photo", geo.loaded_vehicle_image_url],
        ["Invoice", documents.client_invoice],
      ]),
    },
    {
      stage: "In-house Receiving",
      items: buildItems([
        ["Kanta Parchi", receivingProofs.inhouse_kanta_parchi],
        ["Driver Licence", receivingProofs.inhouse_driver_photo],
        ["Vehicle Photo", receivingProofs.inhouse_vehicle_photos],
        ["Unloading Photo", receivingProofs.inhouse_unloading_photos],
        ["Kanta Parchi", replacementInhouse.inhouse_kanta_parchi],
        ["Driver Licence", replacementInhouse.inhouse_driver_license],
        ["Vehicle Photo", replacementInhouse.inhouse_vehicle_photos],
        ["Unloading Photo", replacementInhouse.inhouse_unloading_photos],
      ]),
    },
    {
      stage: "Quality",
      items: buildItems([["Quality Report", quality.quality_report_pdf]]),
    },
    {
      stage: "Tally",
      items: buildItems([
        ["CN/DN Note", cnDn.cn_dn_document_url],
        ["CN/DN Note", tally.cn_dn_document_url],
      ]),
    },
  ];
  return stages.filter((s) => s.items.length > 0);
};

/** PO-level documents (the Tally PO PDF) */
export const collectPoDocuments = (po) => {
  const accounts = asObject(po.accounts_info);
  const items = buildItems([["Purchase Order PDF", asObject(accounts.po_information_from_tally).pdf_url]]);
  return items.length ? [{ stage: "Purchase Order", items }] : [];
};

export const countDocuments = (stages) => stages.reduce((sum, s) => sum + s.items.length, 0);
