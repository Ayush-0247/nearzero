# 55. Moving a project to another workspace (2026-12-27)

People often set everything up in one workspace and only later need another: an agency hands a finished app to its client, or a team splits. Until now the only way was to build the project again and copy its data by hand. This file adds moving a whole project, with its services, variables, domains and data. It builds on [02-concepts.md](02-concepts.md) 2.3, [05-projects-environments-variables.md](05-projects-environments-variables.md) 5.1 and [29-migration.md](29-migration.md) 29.5.

## 55.1 What moves, and who may

- **The unit is a project**: every environment and service in it, their settings, secrets, variables, domains, tasks and deployment history. A single service can't be moved out of its project.
- Only an **owner or admin of both workspaces** can move a project, and only into a workspace whose sign-in rules the session meets (49.3). A workspace the person isn't an owner or admin of isn't offered, and asking for it is "not found".
- Handing an app to a client therefore takes one invitation: the client invites the person as an admin of their workspace, or the person makes the client's workspace and invites them as an admin. The owner role can't be given away (4.6), so a client who should own the workspace makes it.

## 55.2 The servers, one of two ways

A server belongs to one workspace, so the plan asks per server the project runs on:

- **Bring it along.** Offered only when every service on that server is this project's. The server changes workspace with the project. Nothing is stopped, copied or deployed. The server's SSH key goes with it, so a key that a server or an app that stays also uses refuses this way: give the server a key of its own first. A key is never copied to the other workspace.
- **Copy to a server of the other workspace.** The services on it are stopped, their data is copied, and they are deployed on the chosen server, which must be ready and connected. They are down from the stop until they are deployed.

Two servers whose services have a volume of the same name, or publish the same port, can't both be copied to one server: the plan names the two services, and one of them needs another server or another port.

The default is to bring the server along when that is possible. Without either way, the plan says what to do first.

## 55.3 What is copied

- Every named volume the service owns ([17-backup-destinations.md](17-backup-destinations.md) 17.3), with owners, modes and links kept, and a Compose stack's own folder, where its `./` mounts live. The volumes of a stack that isn't running are found by their labels; one Nearzero can't tell apart is named in the plan and not copied.
- The bytes go from the one server's runner to the other's through Nearzero, in parts, over the runners' own connections. The servers never need to reach each other. Nothing is kept on Nearzero's disk; at most three parts of 4 MB are in its memory. A copy that loses its connection for a short while goes on where it was, and one that broke is made again, up to three times. The receiving runner checks the size and SHA-256 before it writes into the volume.
- Nothing is copied while it is in use. Whatever runs of a service is stopped first, also when Nearzero had it as stopped, and it is looked at again after every wait for a server and right before the project changes workspace. What ran again meanwhile is stopped and its data copied once more. A service that something on the server starts again each time ends the move.
- A volume that is on the receiving server already is never replaced, unless an earlier try of the same service's copy made it.
- Not copied, and named in the plan: folders of the server that an app or a stack mounts from outside the stack's own folder (also by `../`, a home folder or a variable), volumes outside the stack (`external`), volumes kept on other storage by their driver's options, and Docker networks made outside the stack, which the person makes on the new server first. For a stack from a repository this is read from the Compose file it was last deployed with.
- The free disk space of the receiving server is checked before anything is stopped: room for everything that is copied to it, and once more for the largest piece, since each is stored and checked before it is unpacked.

## 55.4 What changes with the workspace

- **Git.** Connected accounts stay. For an app that builds from one, Nearzero looks for an account in the new workspace that can read the same repository and uses it. Without one, a server brought along keeps running the app, and it says "No Git source" until an account is chosen; a copy can't be built, so the plan refuses until there is one. An SSH key an app clones with works the same way: the new workspace's key with the same fingerprint is used. The webhook at GitLab, Gitea or Bitbucket stays as it is, since its address and secret don't change; from then on it belongs to the new workspace's account.
- **Images.** An app that runs an image has it pulled again on the new server, so a tag that moves, such as `latest`, can bring a newer version.
- **Backups.** Destinations stay, with their storage keys. The person chooses a destination of the new workspace for the schedules, or drops them. Backups already made stay in the old workspace's storage and list.
- **Domains.** The app's own domains go with it. After a copy they must be pointed at the new server; the plan lists them with the address. A hostname in a DNS zone of the old workspace keeps working as a plain record of that zone, changed to the new address after a copy, and Nearzero no longer manages it. Hostnames that no service uses yet go along with their server. The automatic addresses of a copied service are replaced. An environment whose default was a zone of the old workspace goes back to automatic addresses.
- **Uploaded certificates** go with a server brought along. After a copy, one that covers a domain of the project is on the new server too, and the old workspace keeps its own. Let's Encrypt gives the other domains new ones.
- **Pull request previews** are closed first. They come back with the next push when previews are still on.
- **The status page** of the old workspace no longer shows the services.
- **Access.** Policies and direct access of the old workspace forget the project. In the new one, owners and admins reach it, and members with "All projects".
- A database's public port is kept unless the new server uses it; then it gets another, and the result says so. An app or stack that publishes a port another service there uses refuses the copy.
- **A server brought along** keeps its setup runs, updates and restarts in its history.

## 55.5 The move

- The plan lists the servers, the size of the copy, what changes, and what stands in the way. The person types the project's name.
- Refused while anything of the project deploys, is backed up, restored or deleted, while one of its servers is being set up, restarted or deleted, and while a move from 0.1.x isn't finished for it. The servers a move works on can't be set up, restarted or deleted until it is done.
- It runs in the background, with a state per service. The dialog can be closed; "Show the move" in the project's menu opens it again. It survives a restart of Nearzero. Whoever started it, and the owners and admins of either workspace, can follow and cancel it.
- A server that isn't connected is waited for, for half an hour, and the dialog says so. This holds from the first look at the servers on. A connected server whose Docker doesn't answer while data is copied counts the same way: the half hour runs from the first time until that data is copied, whatever else the server answers meanwhile, and the dialog names the server. After that the move ends as any failure does. Each service is started again on its own, so one that can't be, or a server that is away, keeps no other down; those that couldn't be started are named with the reason, and so is a server where part of the copy may still be.
- **Until the project has changed workspace it is held**: nothing in it can be changed, deployed, started, stopped, backed up or deleted, by a person, the Agent, a push or a schedule. That includes its hostnames, the hostname defaults of its environments and its tasks, and a change that had begun when the move did. Reading works. A push, a tag or a deploy webhook that comes meanwhile is kept with its commit, the newest one per service, and deployed once the move has ended, wherever the project then is. It is forgotten only when its deploy was asked for, so a restart of Nearzero in between loses none.
- **The change itself is one database transaction**, after everything is copied, with the notes for the person, both audit logs' entries and the DNS zones still to publish in it. What the plan rested on is checked again in it: a server of the same name or address in the new workspace, the chosen backup destination, and who else uses an SSH key. Before it, any failure or Cancel starts the stopped services again and nothing has moved. After it, the project is in the new workspace whatever happens next: a service that can't be deployed there says why and can be deployed again, with its data in place. When the answer to that transaction gets lost, Nearzero looks whether it was saved before it does anything else, and never undoes one that was.
- A failure is said in words. One that is Nearzero's own says so, and its log has the details.
- Copied services are deployed at the commit that was running, databases first, then stacks and apps. One that was stopped is copied but not started.
- The old containers, images and routes are removed from the old server. **The old volumes stay there** unless the person ticks "Delete the old copy of the data", and even then only when everything was deployed.
- Both workspaces' audit logs have an entry, naming the other workspace.

## 55.6 The console and the Agent

**The console.** The project's menu on the Projects page has Move to another workspace. The dialog names servers, which a project's pages otherwise never do, because the person has to choose one. While a project moves, its card says so, and every page of it says at the top that nothing can change.

**The Agent** can't move a project. Asked to, it says where the person finds it.

## 55.7 What it isn't

- Two workspaces can't share a server. A project whose server also runs other projects is copied.
- It is not a copy: the project leaves the old workspace.

## Acceptance

1. A project alone on its server moves with "Bring it along": its containers never stop, the server and its key are in the new workspace, and a deploy there works.
2. A project with an app, a Postgres and a stack with a `./data` folder is copied to a server of the new workspace: every row and file is there, owners kept, and each is deployed.
3. A copy that fails half way, a full disk, or Cancel leaves the project where it was, running, and no volume behind on the other server.
4. Someone who is only an admin of one of the two workspaces can't move, and learns nothing about the other.
5. While it copies, a push, a deploy, a due backup and a delete are held back.
6. A key used by a server that stays refuses to bring the server along.
7. After the move no row of the project is left in the old workspace, and no secret of the old workspace (Git account, storage key, SSH key of another server) can be reached from the new one.
8. Nearzero restarted during the copy finishes the move. Restarted right after the project changed workspace, it forgets no note, no audit entry and no DNS record.
9. A database that starts again by itself during the copy is stopped and copied again, and what it wrote is there.
10. Two old servers with a volume of the same name are never copied to one server.
11. One container that can't start again after a cancelled move doesn't keep the other services down.
