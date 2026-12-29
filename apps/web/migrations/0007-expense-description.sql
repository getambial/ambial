ALTER TABLE statement_expense ADD COLUMN expense_description text
CHECK (expense_description IS NULL OR (length(expense_description) <= 1000 AND btrim(expense_description) <> ''));
