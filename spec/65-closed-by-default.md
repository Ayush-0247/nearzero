# 65. Closed by default

## 65.1 New databases are private

Until 1.4.14 every new database got a public port, so a person who only needed it for their own apps had to know to close it.

- The form for a new database asks **Who can connect?** with two choices: **Only apps on the same server**, which is picked, and **Anyone with the password**. An ⓘ says when the second one is useful and that it can be changed later.
- The API takes `public` (databases only). Left out, it is false.
- The Agent makes private databases. It opens one only when the person asks for a public one or for access from outside the server.
- Copies in other environments and databases made from a backup are private, also when the original is public.
- A project moved to another workspace or server keeps what it had: moving never opens or closes a database.
- **Databases that exist already stay as they are.** Closing one could stop something that connects from outside.
- Opening one at creation is in the audit log with its port. Make public and Make private work as before (8.2).

**Acceptance**: after creating each of the six types without choosing anything, the server listens on no address another machine reaches for it, and an app on the same server connects.

## 65.2 A private database from your own computer

People open a port because they want to use a database tool. They need a way that opens nothing.

- A private database also listens on one port of the server's own address (127.0.0.1), from 29999 down. Its deploy picks the port, and it stays the same from then on. A public one has its public port only.
- The Connection card gets a row, **From your computer**, for a private database that was deployed. Its steps are closed until somebody opens them: an SSH command that brings the port to the person's computer, and the connection URL that works while the command runs. Both sides use the same port number, so several databases can be open at once.
- The command names the server's address, its SSH port when it isn't 22, and the user Nearzero signs in as. On the Nearzero host it says root, and an ⓘ says to put another user there if the person signs in as one.
- The row is for people who may see the server. Others keep the internal URL.
- If something else on the server holds the port, the next free one is taken. After three tries the database starts without one: it never fails for this.
- A server's window lists its **Databases open to the internet** on the Security tab, each with its port and **Make private**. With none, the heading isn't there.
- Databases that exist already get their port with their next deploy.
- The runner opens nothing in the firewall for a port on the server's own address.
- The Agent points a person who wants to use a database tool to this row, and doesn't open the database for it.

**Acceptance**: with the command running, a database tool connects to each of the six types at `localhost`; the same port refuses a connection at every other address of the server.

## 65.3 Options that reach the server

A Compose file or an app can ask for more than its own container: the Docker socket, privileged mode, a folder of the server. Whoever deploys that controls the server. On the Nearzero host only Nearzero administrators could (24 G3). On every other server anyone with deploy rights could, with a warning.

- On other servers an **owner or administrator of the workspace** deploys them first. Their deploy is the approval: there is no form to fill in, and nobody else has to do anything afterwards.
- Until then a member's deploy is refused before anything changes, and so are a push's and a webhook's. The message names the options and who to ask.
- After it, anyone with deploy rights, a push and a webhook may run the same again.
- Saving a server folder on an app says the same, and offers no Deploy button to somebody whose deploy would be refused.
- **What asks again.** The Docker socket, privileged mode, the server's network and processes, added capabilities, devices, switched off protections, the server's own folders and other stacks' volumes ask again after any change to the service that has them, because a changed image or command is another program with that power. A folder that only holds data stays approved while its service changes: a new image tag must not stop a push deploy. Another folder asks, and so does writing to one that was read-only.
- **What asks nobody.** Joining a network outside the stack, and the server's clock settings (`/etc/localtime`, `/etc/timezone`) read-only.
- A repository's Compose file that pulls in other files is approved like the rest: whoever pushes there decides what runs. A pasted one runs only when an owner or administrator deploys, every time.
- The audit log says who approved what, once for each new option.
- **What already runs keeps running.** The first start after the update counts everything deployed on other servers as approved, before any deploy runs.
- A copy in another environment or project is a new service, and asks for itself.
- No template asks: none of them uses such an option.

**Acceptance**: a member can't deploy a Compose file with the Docker socket on any server until an owner or administrator did, nor through a push. The day after the update, every push deploy that worked before still works.

## 65.4 A server decides what Nearzero may do on it

Nearzero's runner has root's powers on a server, because Docker does. Until 1.4.15 whoever controlled the console controlled every server connected to it. Now a server can keep Nearzero to its apps, and nothing the console sends changes that.

- Two levels. **Full access** is everything Nearzero does. **Apps only** is apps, databases, their volumes and backups, addresses and certificates. It leaves out commands and tasks on the server itself, its terminal, the server's folders, devices (graphics cards too) and the Docker socket in an app or a stack, privileged mode, Traefik files written by hand, and containers, stacks and volumes that Nearzero didn't make.
- **The level is set on the server**: `sudo /usr/local/bin/nearzero-runner allow apps` or `allow full`; without a word it prints the level. It is one word in `/etc/nearzero/allowed`, which only root writes. The runner reads it before every command. On the Nearzero host it is `sudo nearzero allow apps`, kept as `NEARZERO_RUNNER_ALLOWED` in Nearzero's settings, and an update keeps it.
- A server without the file has Full access, as every server had. A file that others can write, or that says anything else, counts as Apps only.
- **The runner judges, not the control plane.** Every command there is has a line in the runner's table (`runner/src/access/gate.ts`), so a new one can't be added without deciding. Compose files are read by Docker Compose and checked after that, as the finished model, and what runs is exactly the checked copy.
- **What a build may use at Apps only.** Its folder and its Dockerfile are in the stack's or the repository's own folder, or a repository or an image elsewhere. An address that is also the name of a folder here, that climbs with `..`, or that the builder would work out once more (`${…}`, `%{…}`) is refused, and so are caches in a folder and secrets whose names or paths add settings of their own. An image can't be named like one that Nearzero, a builder or another program runs.
- **Whose something is, the runner's own record says**, not a label on a container, since an image or a container can carry any label. A container or network can't be named like an id or like one of Nearzero's own. The runner finds its own container by its id, never by a name.
- A new version of a repository can't put a link where a running container has a folder of the last one mounted, so an automatic restart always finds the folder it had.
- **At both levels, building code runs nothing on the server outside the build.** Git reads settings only from repositories the runner fetched itself, never from a folder inside the code, and Docker's builder doesn't start Git at all. A variable can name a builder's settings file only inside the source, and `project.toml` a buildpack only inside it or by its name.
- The runner's own service is limited as well, where systemd runs it: the system is read-only for it, and home folders, passwords and SSH settings aren't there. Its own scripts for updates and restarts run beside it.
- What goes on at Apps only: security updates and their switch, Restart, monitoring, the daily cleanup, updating the runner, and removing Nearzero.
- **The daily cleanup** at Apps only removes unused images Nearzero built, copied or brought there, and the cache of its builds. Another person's unused images and build cache stay. At Full access it removes every unused image and all build cache (9.4).
- A backup starts the containers it stopped again only while their folders still lead where they did. Nothing runs inside a container that could swap another one's folder.
- A stack that was taken down gives its name and volumes back: what somebody makes under that name later is theirs.
- After a restart Nearzero also starts what somebody else had running, a tunnel without a restart policy say (46.7). At Apps only the runner allows that for the containers it noted itself right before the restart, for a day, and for nothing else.
- **What people see.** A server's Security tab and About Nearzero have **What Nearzero may do here** with the level, and a closed line with the command that changes it and a Copy icon. An older runner shows nothing. While the level is Apps only and the server still has the SSH key it was set up with, a line says that key can still sign in; its ⓘ says how to close that too.
- An action the level doesn't cover is refused with one sentence that says so and the command that allows it, before anything is saved where that is possible.

**Acceptance**: at Apps only, with every message a control plane can send, no file outside the apps' folders is read or written, no process starts on the server, and no container gets the socket, a server folder or more than Docker's default powers. A deploy, a backup, a restore, a security update and a restart work at both levels.
