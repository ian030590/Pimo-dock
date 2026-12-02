CREATE INDEX m_literature_attachment_parent ON m_literature_items(json_extract(content,'$.parentItem'))
WHERE json_extract(content,'$.itemType')='attachment';
