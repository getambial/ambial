CREATE TABLE company_category_settings (
  company_id text PRIMARY KEY REFERENCES company(id),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0)
);
CREATE TABLE company_expense_category (
  company_id text NOT NULL REFERENCES company(id),
  id text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  group_key text NOT NULL,
  archived boolean NOT NULL DEFAULT false,
  position integer NOT NULL DEFAULT 0,
  is_custom boolean NOT NULL DEFAULT false,
  PRIMARY KEY (company_id, id)
);
CREATE UNIQUE INDEX company_custom_category_id_idx ON company_expense_category(id) WHERE is_custom;

CREATE FUNCTION seed_company_categories(target_company text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO company_category_settings(company_id) VALUES (target_company) ON CONFLICT DO NOTHING;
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
    ('other','Other','Business expenses that need another category.',10)
  ) AS seed(id,name,description,position) ON CONFLICT DO NOTHING;
END;
$$;
SELECT seed_company_categories(id) FROM company;

INSERT INTO company_expense_category(company_id,id,name,description,group_key,position)
SELECT DISTINCT company_id, category,
  CASE WHEN category = 'software' THEN 'Software' ELSE initcap(replace(category,'-',' ')) END,
  '', CASE WHEN category = 'software' THEN 'subscriptions' ELSE 'other' END, 11
FROM statement_expense ON CONFLICT DO NOTHING;

CREATE FUNCTION seed_new_company_categories() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM seed_company_categories(NEW.id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER company_categories_on_create AFTER INSERT ON company
FOR EACH ROW EXECUTE FUNCTION seed_new_company_categories();

ALTER TABLE statement_expense ADD CONSTRAINT statement_expense_company_category_fk
FOREIGN KEY (company_id, category) REFERENCES company_expense_category(company_id, id);

CREATE UNIQUE INDEX statement_transaction_company_id_id_idx ON statement_transaction(company_id, id);
ALTER TABLE statement_expense ADD CONSTRAINT statement_expense_company_transaction_fk
FOREIGN KEY (company_id, transaction_id) REFERENCES statement_transaction(company_id, id);
