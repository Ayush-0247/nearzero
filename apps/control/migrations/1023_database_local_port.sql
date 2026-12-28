-- 1023: a private database's port on the server's own address (spec 65.2).

-- Reached from the server itself only (127.0.0.1), so a person can connect through SSH without
-- opening a port to the internet. Set by the database's deploy; null while it is public, and for
-- one that hasn't been deployed since this column came.
ALTER TABLE service ADD COLUMN local_port integer
  CHECK (local_port IS NULL OR local_port BETWEEN 1 AND 65535);

CREATE UNIQUE INDEX service_local_port_idx
  ON service ((coalesce(server_id, '00000000-0000-0000-0000-000000000000'::uuid)), local_port)
  WHERE local_port IS NOT NULL;
