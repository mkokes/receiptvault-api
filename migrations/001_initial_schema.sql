-- Initial schema; see SPEC.md "Data model".
-- Money is integer cents in the receipt's own currency.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE households (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id            uuid PRIMARY KEY,            -- Cognito sub
  household_id  uuid NOT NULL REFERENCES households(id),
  email         text NOT NULL UNIQUE,
  display_name  text
);

CREATE TABLE receipts (
  id              uuid PRIMARY KEY,          -- generated on the phone; makes retries safe
  household_id    uuid NOT NULL REFERENCES households(id),
  uploaded_by     uuid NOT NULL REFERENCES users(id),
  page_count      integer NOT NULL DEFAULT 1 CHECK (page_count BETWEEN 1 AND 10),
  status          text NOT NULL CHECK (status IN ('processing','needs_review','confirmed','failed')),
  vendor          text,
  receipt_date    date,
  subtotal_cents  integer,
  tax_cents       integer,
  total_cents     integer,
  currency        char(3) NOT NULL DEFAULT 'USD',  -- ISO 4217 code from Textract; USD if none detected
  ocr_confidence  jsonb,                     -- per-field confidence, for review highlighting
  captured_at     timestamptz NOT NULL,      -- when the photo was taken
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE receipt_images (
  receipt_id  uuid NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  page        integer NOT NULL,              -- 1 = top of the receipt
  image_key   text NOT NULL,                 -- S3 object key
  ocr_raw     jsonb,                         -- full AnalyzeExpense response for this photo
  PRIMARY KEY (receipt_id, page)
);

CREATE TABLE receipt_line_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id        uuid NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  position          integer NOT NULL,
  description       text,
  quantity          numeric(10,3),
  unit_price_cents  integer,
  amount_cents      integer
);

CREATE INDEX receipts_household_date   ON receipts (household_id, receipt_date DESC);
CREATE INDEX receipts_household_total  ON receipts (household_id, total_cents);
CREATE INDEX receipts_household_status ON receipts (household_id, status);
CREATE INDEX receipts_created_at       ON receipts (created_at);  -- retention job
CREATE INDEX receipts_vendor_trgm      ON receipts USING gin (vendor gin_trgm_ops);
CREATE INDEX line_items_receipt        ON receipt_line_items (receipt_id);
