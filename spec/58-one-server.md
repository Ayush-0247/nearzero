# 58. One server for everything (2026-12-27)

Nearzero keeps the machine it runs on apart from the servers apps run on (32.21). That is the better setup for a team, and too much for someone trying it out or running two small sites: they need a second server before anything is live. This file makes the separation the default instead of a rule. It builds on [09-servers-and-ssh-keys.md](09-servers-and-ssh-keys.md), [22-security-and-permissions.md](22-security-and-permissions.md) 22.2 and [57-first-deployment.md](57-first-deployment.md).

## 58.1 The switch

- An **instance administrator** can let apps run on Nearzero's own server. It is off on every install until then, updates included, and nothing changes for anyone who leaves it off.
- It is turned on where someone finds out they have no server, and in Settings:
  - the first step of the first deployment card and the empty Servers page have "Use this server" beside "Add server";
  - the application, database and Compose dialogs have it where they say there is no server to deploy to;
  - Settings → About Nearzero has the switch "Run apps on this server".
- "Use this server" asks once: "Apps will share this server's memory, processor and disk with Nearzero, so a heavy app or build can slow both down. You can add more servers at any time."
- It is recorded in the audit log.

## 58.2 While it is on

- The Nearzero host is a choice wherever a server is picked for a new service, after the servers that are ready: in the dialogs, in the Agent and over the API. With no other server it is chosen by default.
- It is there for the same people as before: instance administrators, the workspaces they allow, and in those the members who were given it (32.11). Turning it on also allows the workspace the administrator is in, so that its pushes deploy.
- The rules for the host stay: mounting its folders or Docker's socket, joining Nearzero's own networks or answering to the names of its containers needs an instance administrator's approval, an image built there never replaces one that Nearzero runs, and the ports Nearzero uses there (53, 3000, 3443 and 4321) can't be published by an app.
- The Servers page shows it as a card of its own with its state and a link to its monitoring under Settings → About Nearzero, for whoever may see that.
- Copying a service into a new environment works for services on the host too.
- A project on the host can be moved to another workspace that may use the host. It stays where it is.

## 58.3 Turned off again

Nothing new goes on the host. What runs there keeps running, deploying and backing up, as services from before 32.21 do.

## 58.4 What it isn't

- Not the recommended setup for a team: when that machine is down, so are the console and the apps.
- A service doesn't move from the host to a server added later. It is made again there.

## Acceptance

1. On a new install without a server, "Use this server" leads to an app running on that machine, with its own address and certificate, without adding an SSH key.
2. Someone who isn't an instance administrator sees no "Use this server", and the API refuses them.
3. With the switch off, the API, the Agent and the dialogs refuse the host for new services, and services already there still deploy.
4. An app there can't take the console's address or a port Nearzero uses.
5. Uninstalling Nearzero says that apps run on the machine before it removes anything.
