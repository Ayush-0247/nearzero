-- 1027: what a server lets Nearzero do (spec 65.4): 'apps' or 'full', as its runner last said it.
-- The server decides and nothing here changes it. Null until a runner that knows it connects.
ALTER TABLE runner ADD COLUMN access text CHECK (access IN ('apps', 'full'));
