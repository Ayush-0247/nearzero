-- 1014: late backups, restore tests and restores into a new copy (spec 53).

ALTER TABLE backup_schedule
  -- A late backup is counted from here, or from the end of the schedule's last finished run,
  -- whichever is newer: when the schedule was added, switched on or given another time. The
  -- schedules that exist already count from this upgrade, so none is late because of it.
  ADD COLUMN expected_from timestamptz NOT NULL DEFAULT now(),
  -- The due time of the late backup people were last told about, so each is told once.
  ADD COLUMN late_told     timestamptz,
  -- Test a restore of its newest file every week. Off for the schedules that exist already.
  ADD COLUMN test_weekly   boolean     NOT NULL DEFAULT false;

ALTER TABLE backup_run DROP CONSTRAINT backup_run_operation_check;
ALTER TABLE backup_run ADD CONSTRAINT backup_run_operation_check
  CHECK (operation IN ('backup', 'restore', 'test'));

ALTER TABLE backup_run
  -- What a restore test found, in words ("12 tables, 48.0 MB").
  ADD COLUMN note              text,
  -- A restore into a new copy: service_id is the copy, and this the service whose file it is.
  ADD COLUMN into_copy         boolean NOT NULL DEFAULT false,
  ADD COLUMN source_service_id uuid    REFERENCES service (id) ON DELETE SET NULL;

-- A test never holds up its schedule's backups, so these two count backups only; a schedule has
-- one open test at a time.
DROP INDEX backup_run_one_running_idx;
DROP INDEX backup_run_one_queued_idx;
CREATE UNIQUE INDEX backup_run_one_running_idx ON backup_run (schedule_id)
  WHERE status = 'running' AND operation = 'backup' AND schedule_id IS NOT NULL;
CREATE UNIQUE INDEX backup_run_one_queued_idx ON backup_run (schedule_id)
  WHERE status = 'queued' AND operation = 'backup' AND schedule_id IS NOT NULL;
CREATE UNIQUE INDEX backup_run_one_test_idx ON backup_run (schedule_id)
  WHERE operation = 'test' AND status IN ('queued', 'running') AND schedule_id IS NOT NULL;
