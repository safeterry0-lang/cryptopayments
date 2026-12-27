-- Initial schema for the stablecoin checkout Worker.
PRAGMA foreign_keys = ON;

CREATE TABLE orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  website_order_id TEXT NOT NULL UNIQUE,
  checkout_token TEXT NOT NULL UNIQUE,
  price_units INTEGER NOT NULL CHECK (price_units > 0),
  status TEXT NOT NULL CHECK (status IN ('created', 'awaiting_payment', 'confirming', 'paid', 'expired', 'review')),
  network TEXT,
  token TEXT,
  token_contract TEXT,
  decimals INTEGER,
  amount_units INTEGER,
  amount_raw TEXT,
  choice_version INTEGER NOT NULL DEFAULT 0,
  review_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  chosen_at INTEGER,
  paid_at INTEGER
);

CREATE INDEX idx_orders_status ON orders (status);
CREATE INDEX idx_orders_choice ON orders (network, token, amount_raw);

CREATE TABLE amount_locks (
  network TEXT NOT NULL,
  token TEXT NOT NULL,
  amount_units INTEGER NOT NULL,
  order_id INTEGER NOT NULL REFERENCES orders (id),
  choice_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  retained_until INTEGER NOT NULL,
  PRIMARY KEY (network, token, amount_units)
);

CREATE INDEX idx_amount_locks_order ON amount_locks (order_id);
CREATE INDEX idx_amount_locks_retained ON amount_locks (retained_until);

CREATE TABLE transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  network TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  token_contract TEXT NOT NULL,
  token TEXT,
  from_address TEXT,
  to_address TEXT NOT NULL,
  raw_value TEXT NOT NULL,
  amount_units INTEGER NOT NULL,
  has_remainder INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('confirming', 'paid', 'review', 'dropped', 'resolved')),
  order_id INTEGER REFERENCES orders (id),
  review_reason TEXT,
  resolved_action TEXT,
  resolved_note TEXT,
  seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (network, tx_hash, log_index)
);

CREATE INDEX idx_transfers_status ON transfers (status);
CREATE INDEX idx_transfers_order ON transfers (order_id);
CREATE UNIQUE INDEX idx_transfers_one_credit_per_order
  ON transfers (order_id)
  WHERE order_id IS NOT NULL AND status IN ('confirming', 'paid');

CREATE TABLE scan_cursors (
  network TEXT PRIMARY KEY,
  cursor TEXT,
  last_success_at INTEGER,
  last_error TEXT,
  last_attempt_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE webhook_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  order_id INTEGER NOT NULL REFERENCES orders (id),
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_attempt_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);

CREATE INDEX idx_webhook_due ON webhook_outbox (status, next_attempt_at);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  details TEXT
);

CREATE INDEX idx_audit_entity ON audit_log (entity_type, entity_id);

CREATE TABLE watcher_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL
);

INSERT INTO watcher_lease (id, holder, expires_at, acquired_at) VALUES (1, '', 0, 0);

CREATE TABLE alerts (
  key TEXT PRIMARY KEY,
  last_sent_at INTEGER NOT NULL,
  last_message TEXT
);

CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
