ALTER TABLE imagora_identity_links
  ADD COLUMN IF NOT EXISTS imagora_email VARCHAR(320),
  ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS imagora_link_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash VARCHAR(64) NOT NULL UNIQUE,
  imagora_user_id VARCHAR(128) NOT NULL,
  imagora_email VARCHAR(320),
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_imagora_link_transactions_active
  ON imagora_link_transactions (token_hash, expires_at)
  WHERE consumed_at IS NULL;
