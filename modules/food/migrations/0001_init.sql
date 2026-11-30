CREATE TABLE m_food_foods (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, servingGrams INTEGER NOT NULL,
  kcal10 INTEGER NOT NULL, proteinMg INTEGER NOT NULL, fatMg INTEGER NOT NULL, carbsMg INTEGER NOT NULL,
  source TEXT NOT NULL, estimated INTEGER NOT NULL, updated INTEGER NOT NULL
) STRICT;
CREATE TABLE m_food_meals (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, slot TEXT NOT NULL, time TEXT, note TEXT NOT NULL,
  items TEXT NOT NULL CHECK(json_valid(items)), updated INTEGER NOT NULL
) STRICT;
CREATE INDEX m_food_meals_date ON m_food_meals(date);
CREATE TABLE m_food_templates (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, items TEXT NOT NULL CHECK(json_valid(items)), updated INTEGER NOT NULL
) STRICT;
CREATE TABLE m_food_settings (id TEXT PRIMARY KEY, kcal10 INTEGER, updated INTEGER NOT NULL) STRICT;
INSERT INTO m_food_settings VALUES ('daily', NULL, 0);
