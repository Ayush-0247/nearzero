# 63. Half done, half said (2026-12-28)

A search for bugs through deploys, backups, the Agent and the console. Most of what it found was a moment nobody had thought through: a server that drops off for a second, a volume mounted again while the app builds, a request the Agent did half of, a name typed and not yet added. This file builds on the files it names and says what changed in them.

## 63.1 A deploy that is interrupted

- **A server that drops off for a moment** no longer fails a deploy in the middle of going live. The step waits for the server to come back, up to two minutes, and asks again. Cleaning up is patient too: what a failed deploy leaves is removed once the server is back.
- **Addresses are put back.** When a new version can't take over all addresses of a service, the ones that were already moved go back to the version that still runs.
- **A volume that is mounted again stays.** Volumes marked for deletion are read again right before they are deleted. One that a saved setting mounts again by then is kept, with its data.
- **A first deploy that is cancelled half way** leaves nothing on the server: deleting the service removes the containers of a deployment that had started, however it ended.
- **Start and Reload** remove containers of other versions first, so two versions never run beside each other.

## 63.2 Backups and restores

- **A backup or a restore that needs a service for itself has it.** This is for a backup that stops the service while it copies, and for a restore into it. Meanwhile a deploy waits in the queue and says what for; Start, Stop and Reload are refused with the reason. A second run of the same service waits too.
- **Who uses a volume is read again** right before it is emptied for a restore. A container that isn't the service's own stops the restore with its name, before anything is lost; a new container of the service itself is stopped like the others.
- **A backup file knows its database** ([migration 1022](../apps/control/migrations/1022_backup_file_database.sql)). Restoring it goes into that database, also after the schedule was changed to another one or the run was removed.

## 63.3 A stack that answers nobody

"Not answering" ([60](60-easier-every-day.md) 60.10) covers Compose services too: when none of the ports an address leads to is listened on inside the stack, its status says so and its page says which port to change under Domains. Whether it answers is only judged by containers an address leads to; when there are none, nothing is said.

## 63.4 Deploying the newest commit

- An app from Git that has run has **Deploy newest commit** in ⋯ beside **Redeploy**: Redeploy builds the running version's commit again, the other one fetches the branch's newest commit. It asks "Deploy the newest commit of X in Y?" first. A Compose service has only Redeploy, which reads its file again.
- **Redeploy on a deployment that failed or was cancelled** builds the commit of that deployment, as long as the service still deploys from the same repository and branch. It used to build the running version's.

## 63.5 The Agent finishes what was asked

- **Talk is not a name.** At the question which project, "forget it", "whatever", "hold on", "wrong repo" and the like never become a new project. What isn't a name is a message of its own. "call it …" still takes any name.
- **"The second one"** picks from every set of buttons, by their order on the screen. A list with search has no order to go by.
- **A different number is a different thing.** A name is a slip of another only when their numbers are the same and every part of up to three letters has the same letters: "prod-2" never means prod-1, nor "client-b" client-a, nor "acme/api" acme/app. In a deploy, a project is used only when its name is exact; a similar one is offered first.
- **A server that can't be used is never swapped for another.** The person picks one, also when only one is ready.
- **The whole request is done.** After the guided steps of a deploy the Agent started, it goes on with what is left: the second repository, the domain, the backup. "Deploy acme/web and acme/api" deploys both.
- **An answer in words to any question** reaches the Agent when it is none of the choices, instead of closing the question. On the card that asks for access to a repository, another link is used at once.
- **A policy that is off** is asked for the same way after a choice as before one: a yellow row, the card, and a record in the audit log.

## 63.6 Repositories and links

- Links work as they are copied: with "#readme" or "?tab=…" at the end, and GitLab projects inside groups of groups.
- A link on the host of a connected GitLab or Gitea account is that account's repository.
- A link with a login in it isn't used and isn't shown again anywhere; the Agent says to paste it without. An SSH address and a host it can't read are answered in one sentence each.
- Lists hold the newest 200. A repository or a branch outside the list is found by its full name.
- A repository that went away while the list showed is said, and the list shows again.

## 63.7 Fields that keep what is typed

- **Enter keeps the typed text** in a field with suggestions, unless the arrow keys chose one of them or the text is one of them in full. It used to be replaced by the first suggestion. While the list is open Enter only closes it; it never sends the form.
- **Firewall rules**: a domain, country or path that was picked or typed is part of the rule, also when it wasn't added with Enter. One that isn't valid stops the save. A rule meant for one domain can no longer be saved for all of them.
- The repository list of a connected service shows all repositories when it opens, not only those like the saved one.
- A page that follows an address stops asking when the person may no longer see the service, and never waits with more than one redraw behind an open dialog.
- Saved variables stay in the Agent's form until the chat has the answer, so its button works again when the connection failed.
- An open Agent session has a main heading, its name, for screen readers and search engines; the page had one only while it was empty.
- On phones narrower than 400 px the parts of a switcher are closer together and scroll when they still don't fit.

## 63.8 Characters that can't be saved

PostgreSQL can't keep a zero byte, nor half of a character pair in JSON. A request with one is refused with the field's name (400), an address with one is not found (404); both used to be "Something went wrong". What a program prints is kept without them: a build's log no longer loses the piece they were in, and an answer of the Agent that quotes one no longer fails.
