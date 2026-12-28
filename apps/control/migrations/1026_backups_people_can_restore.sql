-- 1026: backups people can find and restore.
--
-- A Redis is backed up like the other databases (spec 66.8). Until now its schedules copied its
-- data volume; from now on they save a snapshot of its data, into the same folder at the same time,
-- and a restore still takes the copies already made. Only schedules of the volume Redis keeps its
-- data in change; one per folder and destination, as the unique index keeps volumes.
UPDATE backup_schedule AS s
   SET kind = 'database', volume_name = NULL, inner_service = NULL, stop_service = false
  FROM service AS v
 WHERE v.id = s.service_id
   AND v.kind = 'redis'
   AND s.kind = 'volume'
   AND s.volume_name = coalesce(nullif(v.settings ->> 'dataVolume', ''), v.app_name || '-data');

-- Which backups are still at their destination, so the Backups tab lists the ones that can be
-- restored (66.9). Keep N marks the runs of the files it deletes from now on; of the files deleted
-- before, only that no schedule counts them any more is known.
ALTER TABLE backup_run ADD COLUMN file_deleted_at timestamptz;
UPDATE backup_run AS r
   SET file_deleted_at = now()
 WHERE r.operation = 'backup'
   AND r.folder IS NULL
   AND r.file_key IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM backup_file AS f
                    WHERE f.key = r.file_key AND f.schedule_id = r.schedule_id);
