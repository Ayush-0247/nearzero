-- 1024: risky Docker options need an owner's or administrator's deploy on every server, not only
-- on the Nearzero host (spec 65.3). What ran before this version counts as approved: the first
-- start after the update writes it down once, and this says when.

ALTER TABLE install_state ADD COLUMN server_options_kept_at timestamptz;
-- A new install has nothing from before.
ALTER TABLE install_state ALTER COLUMN server_options_kept_at SET DEFAULT now();
