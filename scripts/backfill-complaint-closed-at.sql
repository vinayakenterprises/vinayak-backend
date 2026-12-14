-- Optional one-time backfill for complaint_info.complaint_closed_at.
--
-- Complaints closed before complaint_closed_at existed have it empty. The due-date
-- rule then falls back to updated_at, which can move if the complaint is edited
-- after closing. This copies updated_at into complaint_closed_at once, so those
-- dates stop moving. Run on dev first, then prod.

BEGIN;

-- Preview: closed complaints without a closed time
SELECT complaint_id, sale_order_id, created_at, updated_at
FROM public.complaint_info
WHERE complaint_status = 'Closed'
  AND complaint_closed_at IS NULL
ORDER BY complaint_id;

UPDATE public.complaint_info
SET complaint_closed_at = updated_at
WHERE complaint_status = 'Closed'
  AND complaint_closed_at IS NULL;

COMMIT;   -- or ROLLBACK; if the preview looks wrong
