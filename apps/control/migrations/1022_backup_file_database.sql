-- 1022: which database each backup file holds (spec 63.2).

-- Runs are kept for a while, files for as long as their schedule keeps them: once the run that
-- wrote a file was gone, a restore took the database the schedule backs up now. Null: not known
-- (a file from before). Empty: the run named none, so it holds the service's own database, or
-- every database of a MongoDB.
ALTER TABLE backup_file ADD COLUMN database_name text;

UPDATE backup_file f
   SET database_name = coalesce(r.database_name, '')
  FROM backup_run r
 WHERE r.schedule_id = f.schedule_id
   AND r.file_key = f.key
   AND r.operation = 'backup'
   AND r.kind = 'database';
