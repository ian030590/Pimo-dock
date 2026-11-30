ALTER TABLE m_food_meals ADD COLUMN assessment TEXT;
CREATE TABLE m_food_photos (id TEXT PRIMARY KEY, jpeg BLOB NOT NULL) STRICT;
CREATE TABLE m_food_products (barcode TEXT PRIMARY KEY, product TEXT NOT NULL, fetched INTEGER NOT NULL) STRICT;
