-- 1016: the first deployment, its guide and its thank you (spec 57).

-- When the workspace's first app or Compose service went live, and who had asked for that
-- deployment: nobody for one a push started, and for the workspaces filled in below.
ALTER TABLE workspace
  ADD COLUMN first_deployed_at timestamptz,
  ADD COLUMN first_deployed_by uuid REFERENCES person (id) ON DELETE SET NULL;

-- Workspaces that already run something have nothing left to be guided through.
UPDATE workspace AS w
SET first_deployed_at = done.at
FROM (
  SELECT workspace_id, min(coalesce(finished_at, created_at)) AS at
  FROM deployment
  WHERE (status IN ('active', 'not_running', 'previous')
      -- Its service is gone, but it had been live: only those have either of these.
      OR (status = 'removed' AND (container_name IS NOT NULL OR compose_files IS NOT NULL)))
    AND service_kind IN ('application', 'compose')
    AND preview_of IS NULL
  GROUP BY workspace_id
) AS done
WHERE done.workspace_id = w.id;
UPDATE workspace AS w
SET first_deployed_at = now()
WHERE first_deployed_at IS NULL
  AND EXISTS (
    SELECT 1 FROM service AS s
    WHERE s.workspace_id = w.id
      AND s.kind IN ('application', 'compose')
      AND s.preview_of IS NULL
      AND s.status IN ('running', 'stopped')
  );

-- Who closed the guide on the Projects page, per workspace.
CREATE TABLE guide_dismissal (
  person_id    uuid        NOT NULL REFERENCES person (id) ON DELETE CASCADE,
  workspace_id uuid        NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (person_id, workspace_id)
);
CREATE INDEX guide_dismissal_workspace_idx ON guide_dismissal (workspace_id);

-- The thank you after a first deployment is shown until the person closes it or follows its
-- link, and then never again, in any workspace.
ALTER TABLE person ADD COLUMN star_note_ended_at timestamptz;
