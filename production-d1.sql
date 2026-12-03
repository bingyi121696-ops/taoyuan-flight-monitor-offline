CREATE TABLE authority (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision TEXT NOT NULL CHECK (length(revision) = 36),
  state TEXT NOT NULL CHECK (length(state) <= 65536),
  bytes INTEGER NOT NULL CHECK (bytes BETWEEN 0 AND 168000000)
) STRICT;

CREATE TABLE snapshot (
  slot INTEGER PRIMARY KEY,
  gzip BLOB NOT NULL CHECK (length(gzip) BETWEEN 1 AND 500000)
) STRICT;
