# 56. Templates (2026-12-27)

Many people come to a self hosted platform for apps that already exist: a blog, an uptime monitor, a password manager. Until now each one meant finding a Compose file, changing its ports, making its passwords and setting its address by hand. This file adds a catalog of ready apps that deploy in one step. It replaces the decision to leave templates out ([25-open-decisions.md](25-open-decisions.md), [27-dropped.md](27-dropped.md)) and builds on [07-compose.md](07-compose.md).

## 56.1 What a template is

- A Compose file and a few facts about it: its name, one line on what it does, its category, its website, its variables, and one sentence on the first visit.
- **What it creates is an ordinary Compose service.** The file is saved on the service as if it had been pasted, and the values are its variables. Nothing remembers that it came from a template, so everything a Compose service has works, and the person can edit all of it.
- The templates are part of the control plane and change only with a release. Nothing is downloaded to list them, no picture is loaded from another site, and a service made earlier is never changed by a newer template.

## 56.2 The rules every file keeps

- Every image has an exact version, never `latest`, for amd64 and arm64.
- Data is kept in named volumes. Nothing is mounted from the server, no port is published on it, and no option needs an administrator's approval on the Nearzero host. The router reaches the web service on the port the file exposes, and only that service exposes one.
- A service waits for its database to be healthy. A web service has a health check only when its image brings one or its makers document one, because a wrong check fails a good deploy.
- Every `${NAME}` is one of the template's variables or one Nearzero gives (56.4). Passwords and keys are written `${NAME:?}`, so a blank one stops the deploy before anything changes.
- No app is left with a password everyone knows. One whose makers give it such a password (Umami) gets a step that sets its own before anyone can reach it.
- Nobody gets an account just by opening an app's address once its administrator has one. NocoDB takes people by invitation, and Gitea's administrator approves each new account. Vaultwarden's people sign up themselves, so its first visit sentence says how to close that afterwards.
- An app that encrypts what people save in it gets a key of its own. NocoDB would keep it as plain text without one, and Grafana would use a key that is public.
- An app that sizes itself from the memory it sees (Stirling PDF) has a limit of what its makers ask for, so it can't take the whole server's.
- Where an app documents a switch for its own usage statistics, the template turns them off.
- Unit tests check these rules for every template, so one that breaks them can't be released.

## 56.3 Passwords and keys

- Nearzero makes them in the control plane when the service is created, from the secure generator that makes database passwords, and saves them as the service's variables, encrypted as all variables are.
- They are never in the Compose file, the answer to the create request, the audit log or a deploy log.
- The copies in the project's other environments get passwords and keys of their own, since a blank one would only fail later. An environment created afterwards gets the names without values, as it does for every service.

## 56.4 The address, for every Compose file

Many apps must be told their public address. A deploy now gives every stack two more variables beside `APP_NAME`:

- `NEARZERO_URL`, for example `https://blog.example.com`, and `NEARZERO_HOST`, the same without `https://`.
- They name the web service's hostname: a domain the person added comes before an automatic one, and the oldest comes first.
- They are worked out at every deploy, after the hostname is given. Changing the domain and deploying again is all it takes.
- A variable of the same name on the service wins, as for `APP_NAME`.
- The file is checked for options that need an administrator again once the address is known, because `${NEARZERO_HOST:+host}` can switch one on.
- A file that uses one of them on a service with no hostname is refused before anything changes, saying to add a domain.

## 56.5 Creating one

- **Add new > Template** on a project opens the picker: a search, the categories, and one tile per app with its icon, name and line. A project without services also has a "Choose a template" button.
- Choosing one asks only for what is needed: the name (filled in), the server, and, on a server that gives no automatic hostname, a domain. **Deploy** creates the service and starts the deploy.
- That domain must already point at the server, as everywhere else. It may be left empty for an app that doesn't need to know its address.
- Everything is checked before the service is created, so a refusal leaves nothing behind.
- The first visit sentence is shown once the service is created and saved as its description, behind the ⓘ at the service's name, for example "Sign in as admin with ADMIN_PASSWORD from Variables."

## 56.6 Rights, the audit log and the Agent

- Listing needs a place in the workspace. Creating needs what creating a Compose service needs, and deploying needs the right to deploy: without it the service is created and waits for someone who has it.
- The audit log has the usual "service created", with the template's name, and the deploy request.
- The Agent can list the templates and create a service from one, under "Create and configure services" and the same rule for production. It doesn't deploy it: that is its deploy tool, under that tool's own policy. It is never given a password.

## 56.7 The catalog

| Category | Apps |
| --- | --- |
| Websites | WordPress, Ghost |
| Files and notes | Nextcloud, Docmost, Paperless-ngx, Vaultwarden, Stirling PDF, draw.io |
| Automation | n8n, Activepieces, listmonk |
| Analytics and monitoring | Umami, Matomo, Metabase, Grafana, Uptime Kuma |
| Developer tools | Gitea, NocoDB, Adminer, Meilisearch |

- An app whose makers publish no versioned image is left out, because it can't keep the first rule. That is why Excalidraw isn't here and draw.io is.
- An app whose free version reports its usage to its makers and can't be told not to is left out too.
- A person who wants another app pastes its Compose file, as before.

## Acceptance

1. Choosing Uptime Kuma, a server and Deploy leads to a running service at its hostname, with nothing else asked.
2. A Grafana made from its template lets its administrator in with the password found under Variables, and no log or answer shows it.
3. The same template in a project with staging has other passwords there.
4. Adding a domain to a Ghost and deploying again changes the address Ghost uses.
5. On a server with no automatic hostname, creating a Ghost without a domain is refused with the domain named, and no service is left behind.
6. A person who can't add services to an environment can't create one from a template there either.
7. Every template deploys and answers through the router on a real server. The "Newest Docker" run on GitHub checks this for all of them every week (`e2e/templates`).
