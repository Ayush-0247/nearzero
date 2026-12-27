-- 1021: an app that runs but answers nobody at its address (spec 60.10).

-- What the running version's addresses find: null when they are answered (or it has none), else
-- the ports traffic is sent to where nothing listens, the ports the app does listen on, and since
-- when. JSON: Unanswered (deploys/answers.ts).
ALTER TABLE deployment ADD COLUMN unanswered jsonb;
