-- 1018: the DNS zones a move changed (spec 55.4).

-- Zones of the old workspace whose records changed with the switch, until they are published:
-- kept with the move, so a restart of Nearzero right after the switch doesn't forget them.
ALTER TABLE project_move ADD COLUMN zones jsonb NOT NULL DEFAULT '[]';
