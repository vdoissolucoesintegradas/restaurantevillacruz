-- Exclusão de responsáveis sem apagar o histórico: o cadastro some das listas,
-- e os lançamentos antigos continuam ligados a ele. Não altera nenhum cadastro existente.
ALTER TABLE launch_responsibles ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
