-- 1020: backups to Azure Blob Storage and SFTP servers, more S3-compatible stores, and backups
-- made without a schedule (spec 59).

ALTER TABLE backup_destination DROP CONSTRAINT backup_destination_provider_check;
ALTER TABLE backup_destination ADD CONSTRAINT backup_destination_provider_check
  CHECK (provider IN ('aws', 'cloudflare-r2', 'google-cloud', 'backblaze-b2', 'digitalocean',
                      'hetzner', 'wasabi', 'scaleway', 'akamai', 'minio', 'other',
                      'azure-blob', 'sftp'));

-- For Azure, endpoint is https://<account>.blob.core.windows.net and bucket the container. For
-- SFTP, endpoint is sftp://<host>:<port> and bucket the folder. The secrets of every kind are in
-- keys_sealed.
ALTER TABLE backup_destination
  ADD COLUMN sftp_user text CHECK (length(sftp_user) BETWEEN 1 AND 128),
  -- The server's own public key ("ssh-ed25519 AAAA…"), as the person who added it checked it.
  -- Backups go only to a server that proves this key.
  ADD COLUMN host_key  text CHECK (length(host_key) BETWEEN 40 AND 3000),
  ADD CONSTRAINT backup_destination_sftp_check
    CHECK (CASE WHEN provider = 'sftp' THEN sftp_user IS NOT NULL AND host_key IS NOT NULL
                ELSE sftp_user IS NULL AND host_key IS NULL END);

-- A backup made without a schedule carries what a schedule would say. folder is set for those
-- only, so a run whose schedule was deleted is still told from one that never had any.
ALTER TABLE backup_run
  ADD COLUMN folder        text CHECK (length(folder) BETWEEN 1 AND 200),
  ADD COLUMN inner_service text CHECK (length(inner_service) <= 63),
  ADD COLUMN stop_service  boolean NOT NULL DEFAULT false;

-- One at a time of a database, or of a volume, to the same place: their files are named by time.
CREATE UNIQUE INDEX backup_run_one_unscheduled_idx
  ON backup_run (service_id, destination_id, coalesce(volume_name, ''))
  WHERE operation = 'backup' AND folder IS NOT NULL AND status IN ('queued', 'running');
