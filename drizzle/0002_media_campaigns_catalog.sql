-- Mídias do WhatsApp, transcrição de áudio, agendamento de campanhas,
-- segmentação dinâmica, variantes/combos de catálogo e troca de senha inicial.

/* ------------------------------------------------------------------ mídias */

CREATE TABLE IF NOT EXISTS media_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id uuid REFERENCES messages(id) ON DELETE CASCADE,
  customer_id uuid REFERENCES customers(id) ON DELETE CASCADE,
  -- Identificador da Meta; único para não baixar o mesmo binário duas vezes.
  provider_media_id text,
  kind text NOT NULL,
  mime_type text NOT NULL,
  extension text NOT NULL DEFAULT '',
  size_bytes integer NOT NULL DEFAULT 0,
  sha256 text,
  -- Caminho RELATIVO ao diretório de mídia. Nunca aceitar caminho absoluto.
  storage_path text NOT NULL,
  original_filename text,
  duration_seconds integer,
  status text NOT NULL DEFAULT 'STORED',
  error text,
  is_demo boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS media_assets_provider_uq ON media_assets (provider_media_id);
CREATE INDEX IF NOT EXISTS media_assets_message_idx ON media_assets (message_id);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_asset_id uuid REFERENCES media_assets(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS transcription text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS transcription_status text;

/* --------------------------------------------------------------- campanhas */

ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'America/Sao_Paulo';
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS rate_per_minute integer NOT NULL DEFAULT 30;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS max_recipients integer;
-- Trava cooperativa: impede duas execuções simultâneas da mesma campanha.
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS locked_at timestamptz;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS locked_by text;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS last_error text;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS delivered_count integer NOT NULL DEFAULT 0;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS read_count integer NOT NULL DEFAULT 0;

ALTER TABLE campaign_recipients ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE campaign_recipients ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;
ALTER TABLE campaign_recipients ADD COLUMN IF NOT EXISTS provider_message_id text;
ALTER TABLE campaign_recipients ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
ALTER TABLE campaign_recipients ADD COLUMN IF NOT EXISTS read_at timestamptz;

CREATE INDEX IF NOT EXISTS campaign_recipients_pending_idx
  ON campaign_recipients (campaign_id, status, next_attempt_at);

/* ----------------------------------------------------------------- catálogo */

-- Grupos de escolha: "Tamanho" (variante, obrigatório) x "Adicionais" (opcional).
ALTER TABLE modifiers ADD COLUMN IF NOT EXISTS group_key text NOT NULL DEFAULT 'adicionais';
ALTER TABLE modifiers ADD COLUMN IF NOT EXISTS is_required boolean NOT NULL DEFAULT false;
ALTER TABLE modifiers ADD COLUMN IF NOT EXISTS min_select integer NOT NULL DEFAULT 0;
ALTER TABLE modifiers ADD COLUMN IF NOT EXISTS max_select integer NOT NULL DEFAULT 0;

-- Distingue a escolha obrigatória (tamanho, proteína) do opcional (ovo, farofa).
ALTER TABLE order_item_modifiers ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'ADDON';
ALTER TABLE order_item_modifiers ADD COLUMN IF NOT EXISTS group_key text;

ALTER TABLE combo_items ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS combo_items_uq ON combo_items (combo_id, product_id);

/* ------------------------------------------------------------------ clientes */

ALTER TABLE customers ADD COLUMN IF NOT EXISTS birth_date date;

/* ------------------------------------------------------------------ usuários */

-- Senha do seed não pode ser usada silenciosamente em produção.
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz;
