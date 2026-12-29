ALTER TABLE receipt
  ALTER COLUMN file_bytes DROP NOT NULL,
  ADD COLUMN storage_key text CHECK (storage_key IS NULL OR length(storage_key) BETWEEN 1 AND 512),
  ADD CONSTRAINT receipt_content_source_check CHECK (
    (file_bytes IS NOT NULL AND storage_key IS NULL)
    OR (file_bytes IS NULL AND storage_key IS NOT NULL)
  );
