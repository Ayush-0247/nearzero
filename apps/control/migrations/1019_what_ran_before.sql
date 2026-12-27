-- 1019: what a server ran before it restarted, however it was restarted (spec 46.7).

-- Which boot the server's runner last connected from, and the services' containers that ran then:
-- a runner that connects from another boot tells that the server restarted meanwhile, and what
-- has to run again. JSON: RestartContainer[] (server-setup/server-restart-state.ts).
ALTER TABLE runner ADD COLUMN boot_id text;
ALTER TABLE runner ADD COLUMN ran jsonb NOT NULL DEFAULT '[]';

-- A restart Nearzero didn't start: from the provider's console, or after a power cut.
ALTER TABLE server_restart ADD COLUMN outside boolean NOT NULL DEFAULT false;

-- The containers of a Compose service that somebody stopped one by one: ids, as a JSON array.
-- They stay stopped on purpose, so the service isn't down for them (spec 5.2).
ALTER TABLE service ADD COLUMN left_stopped jsonb NOT NULL DEFAULT '[]';
