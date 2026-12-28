# 64. Upgrades that are tested

People upgrade the release they have, not the one being built. Until 1.4.14 the install suite ran the same version's installer twice, so no test installed a public release and moved it to the next one.

## 64.1 From the last public release

`e2e/upgrade/upgrade.e2e.ts` (`bun run --cwd e2e test:upgrade`) installs the newest public release before this source's version, with its own installer from GitHub, checked against its checksum. That release then sets up a second server over SSH and runs there:

- an app with a volume, variables, a domain and two deployed versions;
- a Postgres with 5,000 rows, and a backup of it in a bucket;
- a Compose service with a volume.

Then the install command of this source runs, without any setting that names another image. The host can't reach the registry during it, so the installer uses the copy of this source's image the test put there (3.2, C2-17).

**Acceptance**

- The app is asked about ten times a second and the database about twice a second, from before the upgrade until the server's own runner is updated too. Every answer is right, and the containers are the same ones.
- The session from before still works, and so do the password, services, variables, volume, rows and deployments.
- The older release's backup restores. The version of the app it deployed comes back with a rollback. New deploys of all three work.

## 64.2 Going back

The documented steps return the install to the release before, with the data saved before the upgrade: name that release's image in `/opt/nearzero/.env`, `nearzero restore-db` the file, and run that release's installer. The apps keep running, a deploy works, and the install upgrades again.

The saved data names the container each app had then. A deploy made after the file was saved has replaced that container, so the server's runner sends the address to the app's running one instead (`#whereTheyRun`, `runner/src/router/router.ts`): only when the named container is gone, and only to a container of the same app. On the Nearzero host an older installer puts the older runner back, so an app there that was deployed since needs a deploy.

The order matters. An older installer never replaces a newer official image (3.2), and an older version refuses a database a newer one has changed.

## 64.3 Older releases

`e2e/upgrade/older.e2e.ts` (`test:upgrade-older`) installs the first public release and one of each later line on a machine of its own, makes an account, a workspace and a project, and upgrades straight to this source. The data, the session, the password and the secrets are kept. `NZ1_E2E_OLDER` names other releases.

## 64.4 When they run

Both run every Monday and on request (`newest-docker.yml`), the first on Docker's newest release and on Docker 29's classic image store. The first also runs in `release.yml`, and nothing is published unless it passes.
