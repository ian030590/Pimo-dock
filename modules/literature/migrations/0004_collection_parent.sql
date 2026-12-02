ALTER TABLE m_literature_collections ADD COLUMN parent TEXT;
UPDATE m_literature_meta SET library_version=0;
