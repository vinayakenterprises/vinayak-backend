-- One-time backfill: create overdue_summary_report rows for orders that already
-- have an invoice in sales_orders.invoice_and_dispatch but no overdue row yet.
--
-- Before this change the overdue row was only created on CRM quality confirmation,
-- so invoiced orders still waiting for quality confirmation have no row.
--
-- Uses the same mapping as the invoice-details-from-tally API:
--   sale_order_id <- sales_orders.id
--   invoice_no    <- invoice_and_dispatch.invoices[0].invoice (trimmed)
--   invoice_date  <- invoice_and_dispatch.actual_dispatch_date
--   client_name   <- sales_orders.client_name
--   balance       <- invoice_and_dispatch.total_invoice_amount
--   invoice_url   <- invoice_and_dispatch.invoices[0].invoice_url
-- Skips Advance dispatch orders and invoice numbers already in the table.
--
-- Run the PREVIEW first, check the rows, then run the INSERT on dev before prod.

-- 1. PREVIEW: rows that would be inserted
SELECT
  so.id AS sale_order_id,
  BTRIM(so.invoice_and_dispatch->'invoices'->0->>'invoice') AS invoice_no,
  so.invoice_and_dispatch->>'actual_dispatch_date' AS invoice_date,
  so.client_name,
  REPLACE(so.invoice_and_dispatch->>'total_invoice_amount', ',', '') AS balance,
  so.invoice_and_dispatch->'invoices'->0->>'invoice_url' AS invoice_url
FROM public.sales_orders so
WHERE NULLIF(BTRIM(so.invoice_and_dispatch->'invoices'->0->>'invoice'), '') IS NOT NULL
  AND NULLIF(BTRIM(so.invoice_and_dispatch->>'total_invoice_amount'), '') IS NOT NULL
  AND LOWER(BTRIM(COALESCE(so.dispatch_type, ''))) <> 'advance'
  AND NOT EXISTS (
    SELECT 1
    FROM public.overdue_summary_report existing
    WHERE LOWER(BTRIM(existing.invoice_no::text))
        = LOWER(BTRIM(so.invoice_and_dispatch->'invoices'->0->>'invoice'))
  )
ORDER BY so.id;

-- 2. INSERT (run inside a transaction; COMMIT only if the count matches the preview)
-- BEGIN;
--
-- INSERT INTO public.overdue_summary_report (
--   sale_order_id, invoice_date, invoice_no, client_name, balance, invoice_url
-- )
-- SELECT
--   so.id,
--   NULLIF(so.invoice_and_dispatch->>'actual_dispatch_date', '')::date,
--   BTRIM(so.invoice_and_dispatch->'invoices'->0->>'invoice'),
--   so.client_name,
--   REPLACE(so.invoice_and_dispatch->>'total_invoice_amount', ',', '')::numeric,
--   so.invoice_and_dispatch->'invoices'->0->>'invoice_url'
-- FROM public.sales_orders so
-- WHERE NULLIF(BTRIM(so.invoice_and_dispatch->'invoices'->0->>'invoice'), '') IS NOT NULL
--   AND NULLIF(BTRIM(so.invoice_and_dispatch->>'total_invoice_amount'), '') IS NOT NULL
--   AND LOWER(BTRIM(COALESCE(so.dispatch_type, ''))) <> 'advance'
--   AND NOT EXISTS (
--     SELECT 1
--     FROM public.overdue_summary_report existing
--     WHERE LOWER(BTRIM(existing.invoice_no::text))
--         = LOWER(BTRIM(so.invoice_and_dispatch->'invoices'->0->>'invoice'))
--   );
--
-- COMMIT;   -- or ROLLBACK;
