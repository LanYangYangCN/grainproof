CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  region TEXT NOT NULL,
  total INTEGER NOT NULL
);

CREATE TABLE items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  qty INTEGER NOT NULL
);

CREATE TABLE tags (
  order_id INTEGER NOT NULL REFERENCES orders(id),
  tag TEXT NOT NULL,
  PRIMARY KEY (order_id, tag)
);
