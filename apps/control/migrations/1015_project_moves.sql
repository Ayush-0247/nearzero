-- 1015: moving a project to another workspace (spec 55).

-- A project changes workspace together with everything that names both it and the workspace, in
-- one transaction, so these are checked at its end when it asks for that.
ALTER TABLE environment
  ALTER CONSTRAINT environment_project_id_workspace_id_fkey DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE service
  ALTER CONSTRAINT service_environment_id_project_id_workspace_id_fkey
  DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE backup_schedule
  ALTER CONSTRAINT backup_schedule_service_id_workspace_id_fkey DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE backup_schedule
  ALTER CONSTRAINT backup_schedule_destination_id_workspace_id_fkey
  DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE server
  ALTER CONSTRAINT server_ssh_key_id_workspace_id_fkey DEFERRABLE INITIALLY IMMEDIATE;

CREATE TABLE project_move (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          uuid        NOT NULL,
  project_name        text        NOT NULL,
  from_workspace_id   uuid        REFERENCES workspace (id) ON DELETE SET NULL,
  from_workspace_name text        NOT NULL,
  to_workspace_id     uuid        REFERENCES workspace (id) ON DELETE SET NULL,
  to_workspace_name   text        NOT NULL,
  requested_by        uuid        REFERENCES person (id) ON DELETE SET NULL,
  state               text        NOT NULL DEFAULT 'running'
                      CHECK (state IN ('running', 'done', 'failed', 'cancelled')),
  phase               text        NOT NULL DEFAULT 'waiting'
                      CHECK (phase IN ('waiting', 'checking', 'stopping', 'copying', 'switching',
                                       'deploying', 'cleaning', 'undoing', 'finished')),
  -- What the person chose: each server's way, the backup destination, the old data.
  choices             jsonb       NOT NULL,
  -- Set in the transaction that changes the workspace: from then on nothing is undone.
  switched_at         timestamptz,
  cancel_requested_at timestamptz,
  -- Since when it waits for a server that isn't connected, or for work that has to end first.
  waiting_since       timestamptz,
  waiting_for         text,
  -- Why it stopped; before the switch, everything is then put back.
  error               text,
  -- What is left for the person to do, or worth knowing, in words.
  notes               jsonb       NOT NULL DEFAULT '[]',
  job_id              bigint,
  created_at          timestamptz NOT NULL DEFAULT now(),
  finished_at         timestamptz
);
CREATE UNIQUE INDEX project_move_one_running_idx ON project_move (project_id)
  WHERE state = 'running';
CREATE INDEX project_move_project_idx ON project_move (project_id, created_at DESC);

CREATE TABLE project_move_item (
  move_id          uuid    NOT NULL REFERENCES project_move (id) ON DELETE CASCADE,
  position         integer NOT NULL,
  service_id       uuid    NOT NULL,
  service_name     text    NOT NULL,
  kind             text    NOT NULL,
  app_name         text    NOT NULL,
  environment_name text    NOT NULL,
  -- The server it leaves; null is the Nearzero host.
  from_server_id   uuid,
  way              text    NOT NULL CHECK (way IN ('bring', 'copy')),
  -- The server its data is copied to; null when its server comes along.
  to_server_id     uuid,
  -- Whether it ran when the move began, so it runs again after it.
  was_running      boolean NOT NULL,
  commit_hash      text,
  -- The push, tag or webhook that came last while it was held; it is deployed after the move.
  pushed           jsonb,
  -- The containers this move stopped, first stopped first, to start again if it is undone.
  stopped          jsonb   NOT NULL DEFAULT '[]',
  -- What is copied: volumes and the stack's folder, each with its size and whether it is there.
  pieces           jsonb   NOT NULL DEFAULT '[]',
  total_bytes      bigint,
  copied_bytes     bigint  NOT NULL DEFAULT 0,
  state            text    NOT NULL DEFAULT 'waiting'
                   CHECK (state IN ('waiting', 'stopping', 'copying', 'copied', 'deploying',
                                    'done', 'failed')),
  deployment_id    uuid,
  error            text,
  PRIMARY KEY (move_id, position)
);
CREATE INDEX project_move_item_service_idx ON project_move_item (service_id);

-- The move that holds a project and its services: nothing in them changes meanwhile.
ALTER TABLE project ADD COLUMN moving_id uuid REFERENCES project_move (id) ON DELETE SET NULL;
ALTER TABLE service ADD COLUMN moving_id uuid REFERENCES project_move (id) ON DELETE SET NULL;
