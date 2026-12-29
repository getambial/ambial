-- Allow UK sole trader business profiles, owner's drawings / capital introduced treatments,
-- and SA103-aligned default expense categories for sole trader companies.

ALTER TABLE company
  DROP CONSTRAINT IF EXISTS company_business_profile_check,
  ADD CONSTRAINT company_business_profile_check CHECK (
    (country_code IS NULL AND business_type IS NULL)
    OR (
      country_code IS NOT NULL
      AND business_type IS NOT NULL
      AND country_code = 'GB'
      AND business_type IN ('limited-company', 'sole-trader')
    )
  );

ALTER TABLE statement_treatment
  DROP CONSTRAINT IF EXISTS statement_treatment_kind_check,
  ADD CONSTRAINT statement_treatment_kind_check CHECK (
    kind IN (
      'other-income',
      'expense-refund',
      'dividend',
      'tax-payment',
      'owner-drawings',
      'owner-capital'
    )
  );

ALTER TABLE statement_treatment_reversal
  DROP CONSTRAINT IF EXISTS statement_treatment_reversal_kind_check,
  ADD CONSTRAINT statement_treatment_reversal_kind_check CHECK (
    kind IN (
      'other-income',
      'expense-refund',
      'dividend',
      'tax-payment',
      'owner-drawings',
      'owner-capital'
    )
  );

CREATE OR REPLACE FUNCTION seed_company_categories(target_company text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_business_type text;
BEGIN
  SELECT business_type INTO v_business_type FROM company WHERE id = target_company;
  INSERT INTO company_category_settings(company_id) VALUES (target_company) ON CONFLICT DO NOTHING;

  IF v_business_type = 'sole-trader' THEN
    INSERT INTO company_expense_category(company_id,id,name,description,group_key,position)
    SELECT target_company, seed.id, seed.name, seed.description, seed.id, seed.position FROM (VALUES
      ('materials','Cost of goods bought for resale','Stock, raw materials and direct costs of goods sold (SA103).',0),
      ('office','Office, phone & internet','Stationery, software, phone, broadband and postage (SA103).',1),
      ('premises','Premises, rent & utilities','Business rent, rates, power and heating costs (SA103).',2),
      ('travel','Car, van & travel','Business mileage, rail, flights and accommodation (SA103).',3),
      ('marketing','Advertising & marketing','Advertising, website promotion and business marketing (SA103).',4),
      ('professional-services','Accountancy, legal & professional fees','Accountant, solicitor and professional adviser fees (SA103).',5),
      ('insurance','Insurance','Public liability, professional indemnity and business insurance.',6),
      ('bank-fees','Bank & payment fees','Business bank charges and card processing fees (SA103).',7),
      ('subscriptions','Software & subscriptions','Cloud hosting, SaaS tools and trade subscriptions.',8),
      ('repairs','Repairs & maintenance','Repairs and maintenance of business equipment and premises (SA103).',9),
      ('other','Other allowable expenses','Other allowable business expenses for Self Assessment (SA103).',10)
    ) AS seed(id,name,description,position) ON CONFLICT DO NOTHING;
  ELSE
    INSERT INTO company_expense_category(company_id,id,name,description,group_key,position)
    SELECT target_company, seed.id, seed.name, seed.description, seed.id, seed.position FROM (VALUES
      ('materials','Materials & supplies','Materials and supplies used by your business.',0),
      ('office','Office & communications','Office supplies, phone and internet costs.',1),
      ('premises','Premises & utilities','Rent, utilities and other business premises costs.',2),
      ('travel','Travel','Business transport, accommodation and travel costs.',3),
      ('marketing','Marketing & advertising','Advertising and promoting your business.',4),
      ('professional-services','Professional fees','Legal, accounting and other professional services.',5),
      ('insurance','Insurance','Insurance for your business.',6),
      ('bank-fees','Bank & payment fees','Bank charges and payment processing fees.',7),
      ('subscriptions','Subscriptions','Software and other recurring subscriptions.',8),
      ('repairs','Repairs & maintenance','Maintaining and repairing business equipment.',9),
      ('payroll','Director salary & payroll','Director salary, wages and employer payroll costs.',10),
      ('other','Other','Business expenses that need another category.',11)
    ) AS seed(id,name,description,position) ON CONFLICT DO NOTHING;
  END IF;
END;
$$;
