ALTER TABLE company
  ADD COLUMN country_code text,
  ADD COLUMN business_type text,
  ADD CONSTRAINT company_business_profile_check CHECK (
    (country_code IS NULL AND business_type IS NULL)
    OR (country_code IS NOT NULL AND business_type IS NOT NULL
      AND country_code = 'GB' AND business_type = 'limited-company')
  );
