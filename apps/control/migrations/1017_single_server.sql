-- One server for everything (spec 58): whether new services may go on the machine Nearzero runs
-- on. Off for every install until an instance administrator turns it on.
ALTER TABLE install_state
  ADD COLUMN host_deploys boolean NOT NULL DEFAULT false;
