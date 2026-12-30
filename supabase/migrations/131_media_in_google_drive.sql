-- 131: uploaded files live in Google Drive, not Supabase Storage.
--
-- Supabase's free plan blocks the whole project once egress passes 5 GB, and
-- image views were what used it. A Drive-backed row has bucket = 'drive' and
-- storage_path / webp_path = '<drive file id>/<uuid>.<ext>'. The old bucket
-- names stay valid so rows not yet moved by scripts/media-to-drive.ts load.
ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS media_assets_bucket_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_bucket_check
  CHECK (bucket IN ('drive', 'media-private', 'media-customer-public'));
