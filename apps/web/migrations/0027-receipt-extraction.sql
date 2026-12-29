-- Store locally extracted receipt fields (supplier, date, total, VAT, reference) from digital PDFs and filenames.

ALTER TABLE receipt
  ADD COLUMN extracted_metadata jsonb;
