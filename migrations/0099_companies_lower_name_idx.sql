-- Job feeds look a company's domain up by exact lower-case name, once per
-- posting. Without this each lookup read the whole table.
CREATE INDEX IF NOT EXISTS idx_companies_lower_name ON companies (lower(name)) WHERE domain IS NOT NULL;
