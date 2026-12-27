# 54. A command before going live (2026-12-27)

Most apps with a database need a step between "built" and "live": the migration. Until now it had to hide in the start command, where it runs again at every restart and in every copy of the app, or be typed in the terminal after a deploy, when the new version is already serving against the old tables. This file adds one command per application that Nearzero runs once per deploy, before the new version goes live. It builds on [06-applications.md](06-applications.md) 6.5 and [23-non-functional.md](23-non-functional.md) 23.1.

## 54.1 The setting

- **"Command before going live"** is one line in an app's Settings, under Deployment settings, for example `npm run migrate`. Empty means none. The new application page has it under "Advanced build commands".
- It needs the same right as the build settings (configure). It is at most 2,000 characters, without line breaks, as the other commands are.
- Applications only. A Compose stack already has a way: a service that runs the command and ends, which the others depend on. Setting it there is refused, saying so.
- Saving it changes nothing that runs. The next deploy uses it, so it isn't shown as a change waiting for a deploy.
- The audit log says that it was set or removed, never what it is.
- On the Nearzero host, an administrator's approval of an app with bind mounts covers this command too: changing it needs a new approval. Approvals given before this file stay valid while there is no command.
- The Agent can set and read it, under its "Create and configure services" policy. A command that looks like it holds a secret is refused.

## 54.2 When it runs

- Once per deploy, after the image is built or pulled and before anything of the running version is touched: before it is stopped (an app that publishes ports), and before traffic moves.
- It runs in a container of its own, made from the **new version's image**, with that version's variables, `PORT`, volumes, bind mounts and file mounts, on the private network, so it reaches the app's database by name. It publishes no port, has no name on the network, and nothing routes to it.
- It is started by a shell, the way the app's builder expects, so the programs the build installed are found: `/bin/sh -c` for a Dockerfile, an image, Railpack and Static; a login shell for Nixpacks; the buildpacks launcher for Heroku and Paketo.
- **It must end with exit code 0.** Then the deploy goes on. Any other end fails the deploy, and the running version keeps serving, never stopped.
- It may run for 30 minutes. Then it is stopped and the deploy fails.
- **Reload** runs the same version again, so the command isn't run. **Rolling back** starts a version that was live before, so it isn't run either, and the log says so. A command can't be undone by a rollback: what it did to the database stays.
- Cancelling the deploy stops it, also when the deploy is still waiting for one that an earlier attempt started.
- The server losing its connection to Nearzero for a moment doesn't stop it: Nearzero reads how it ended once the server is back, for up to two minutes.
- When Nearzero itself restarts during the command, the command isn't cut off: the deploy, which starts from the beginning, waits for it and then runs it again. So a command must be safe to repeat, as migration tools are. The ⓘ says it.

## 54.3 The log

- The deploy's log shows the command, its output as it is printed, and how long it took.
- The output is cleaned like a crashed container's: the values of the app's variables of four characters or more read "[redacted]", logins inside connection strings "[credentials-redacted]", and terminal codes go. Only whole lines are shown, so a value cut in two on its way is still found, and a value of several lines is found line by line.
- A failure says what happened: the exit code, that the program isn't in the image (127), that it can't be run (126), that memory ran out, that the image has no shell, or that the time was up.

## 54.4 Pull request previews

- A preview **doesn't run the command** unless its app's preview settings say so. A preview has its app's variables, so a pull request's migration could otherwise change the live database.
- The switch "Run the command before going live" shows in the preview settings only while the app has a command, with that warning behind its ⓘ.

## 54.5 What it isn't

- Its container is never taken for the app: the service's labels, which Docker hands on from the image, are blanked, as for a backup's helpers ([53-backups-you-can-trust.md](53-backups-you-can-trust.md) 53.2). The logs, the terminal, the health watch and the status page don't see it.
- Its container is removed when it ends, however it ends. One left behind by a stopped Nearzero goes with the app's next deploy, whichever kind it is (a Reload or a rollback too), or when the app is deleted. If it still runs, that deploy waits for it first.

## Acceptance

1. An app with `npm run migrate` deploys: the log shows the command and its output, and only then "Starting …". A second deploy runs it again.
2. A command that exits with 1 fails the deploy with "exited with code 1". The version that ran before still serves and was never stopped, for an app that publishes ports too.
3. A variable's value printed by the command reads "[redacted]" in the log, also when it is printed in two parts.
4. Reload, a rollback and a preview don't run it. A preview does once its settings say so.
5. Cancelling a deploy while the command runs leaves no container behind and the old version serving.
6. An app built with each builder finds the programs its build installed.
7. An app without a command deploys exactly as before, and a host approval given earlier is still valid.
