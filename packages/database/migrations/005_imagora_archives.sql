CREATE TABLE IF NOT EXISTS imagora_archives (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_key TEXT NOT NULL UNIQUE,
  user_id UUID NOT NULL REFERENCES users(id),
  prompt_id UUID NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('draft', 'own', 'submission')),
  status TEXT NOT NULL CHECK (status IN ('saved', 'pending', 'accepted', 'rejected')),
  image_url TEXT NOT NULL,
  thumb_url TEXT NOT NULL,
  width SMALLINT NOT NULL,
  height SMALLINT NOT NULL,
  file_size INTEGER NOT NULL,
  metadata JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_imagora_archives_user ON imagora_archives (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_imagora_archives_pending ON imagora_archives (prompt_id) WHERE status = 'pending';
