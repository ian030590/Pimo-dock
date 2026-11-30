CREATE TABLE m_bible_marks (
  book TEXT NOT NULL, chapter INTEGER NOT NULL, verse INTEGER NOT NULL,
  color TEXT CHECK (color IN ('yellow','green','blue','pink','orange','purple')),
  note TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL,
  PRIMARY KEY (book, chapter, verse)
) STRICT;
