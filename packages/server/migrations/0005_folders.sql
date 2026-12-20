-- 0005_folders: folders organise pages within a space (design §12.8, DECISIONS D14, D31).
--
-- Folders never change who can open a page; listing a folder is filtered by
-- canRead like any page list (hard rule 6). A page can sit in folders of any
-- space the adder can create in, as long as the adder can read it.

CREATE TABLE folders (
  id          TEXT NOT NULL PRIMARY KEY,                  -- fd_…
  space_id    TEXT NOT NULL REFERENCES spaces (id),
  parent_id   TEXT REFERENCES folders (id),               -- same space; NULL at the top
  name        TEXT NOT NULL,                              -- 1–24 chars, no '/'
  depth       INTEGER NOT NULL CHECK (depth BETWEEN 1 AND 3),
  created_by  TEXT NOT NULL REFERENCES users (id),
  created_at  BIGINT NOT NULL,
  UNIQUE (space_id, parent_id, name)
);
-- NULL parents are distinct in UNIQUE; top-level names need their own index (D14).
CREATE UNIQUE INDEX folders_top_name ON folders (space_id, name) WHERE parent_id IS NULL;
CREATE INDEX folders_parent ON folders (parent_id);

CREATE TABLE folder_items (
  folder_id  TEXT NOT NULL REFERENCES folders (id),
  page_id    TEXT NOT NULL REFERENCES pages (id),
  added_by   TEXT NOT NULL REFERENCES users (id),
  added_at   BIGINT NOT NULL,
  PRIMARY KEY (folder_id, page_id)
);
CREATE INDEX folder_items_page ON folder_items (page_id);
