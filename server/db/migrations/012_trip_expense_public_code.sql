-- Rodada 5 segurança: colunas que só nasciam via DDL em runtime
-- (ensureTripExpenseSchema) viram migration da janela, para a role de
-- runtime de menor privilégio não precisar de ALTER TABLE.
-- Idempotente; em produção as colunas já existem.
ALTER TABLE IF EXISTS trip_expenses ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE IF EXISTS trip_expenses ADD COLUMN IF NOT EXISTS public_code TEXT;
ALTER TABLE IF EXISTS trip_expenses ADD COLUMN IF NOT EXISTS public_token TEXT;
ALTER TABLE IF EXISTS trip_expenses ALTER COLUMN driver_id DROP NOT NULL;
