# 62. An Agent that asks with buttons every time, and pages that say what is happening (2026-12-28)

The owner's requests after deploying from the chat more than once: the first deploy asked with buttons and the next ones in words, connecting a Git account meant leaving the chat, and several pages said "Checking…" or put things where nobody looks. This file builds on the files it names and says what changed in them.

## 62.1 Asked the same way every time

- Whenever the Agent needs a choice, at any point of a chat, it shows the choices as buttons. `ask_person` asks one question with 2 to 8 answers; `deploy_repository` runs the guided deploy of [19](19-agent.md) 19.7, the tenth time as the first; `connect_git_account` shows the Connect buttons. Up to 8 choices are always buttons, repositories and branches too; more are a list with search. The Agent never lists choices in words and never says which provider, account or server it needs to be told.
- An action that can't go on without a choice shows it and goes on by itself with the answer: the server (30d R4-08), and now the branch of a repository that has several.
- A name that fits more than one project, service or server is asked about too ("Which service do you mean?"), and the action goes on with the one picked. A name that fits nothing is no failure: its row has a grey dash and "Not found", never the red cross; the reason is behind the row's chevron, the Agent gets what there is and goes on, and the turn doesn't count a failed step. Red stays for what was refused or went wrong.
- With no server ready, or the named one not set up, what was picked so far waits: **Check again**, **Open Servers**, and the servers that are ready. Nothing is asked twice, and a look that changes nothing is one short sentence.
- With several Git accounts, the one that can see the repository is found. A listing reads them all.
- A message typed while a question waits is its answer when it reads as one: an option's name with a typo or words around it, "the second one", a branch, a repository's link, a new project's name. The same turn goes on. Anything else starts a new turn, as before.
- What is confirmed (deleting, a server command, a rollback) and what goes in a secure form is never read out of a message. On the variables form "skip" and "deploy without them" are answers; "no", "later" and "not now" aren't, because they may mean the deploy.

## 62.2 Connect, or paste a link, in the chat

- Every card that asks where the code is has a field for the link of a public repository beside the accounts. Someone who wants no Git account gets that field alone.
- A Connect button opens the connect dialog in a small window beside the chat. When it is done the window closes, and the chat goes on with the account that is new. On phones, and where the browser blocks windows, the link opens as before and comes back to the chat.
- While the buttons show, the open chat asks every 4 seconds whether an account was connected, in that window or in any other.
- "Connect another account" works with some connected already, and offers to use one of those instead.

## 62.3 A project of one's own name

- The project question lists the projects, a new one named after the repository, and a field for a name of the person's own. A name that a project already has means that project.
- A project named in the request that doesn't exist is the first choice, as a new one.

## 62.4 Variables

- **Import .env file** reads a file, chosen or dropped on the form: its values fill the names that are there and add the rest. The form says how many it filled, and names the lines it couldn't read by number.
- Names without a value are listed under the rows and each leads to its field. They don't stop the deploy.
- The buttons follow from what is filled in: nothing, **Deploy without them**; some of it, **Deploy anyway** with an ⓘ that says the empty ones are left out, and **Deploy without them**; all of it, only **Deploy**.
- A name of more than 22 characters has its own line, with the value's field under it.

## 62.5 A question that was passed over

A question left behind by a new message is one quiet line in its place, "Which branch of acme/web should I deploy? · Not answered". It has no buttons left, and Nearzero adds no message about it.

## 62.6 How a chat stands

- A mark before a chat's name says the Agent has something for the person. Yellow: it waits for their answer, and the mark stays until they gave one. Blue: a finished answer they haven't opened yet; red: one that failed; grey: one that was stopped; yellow again: one that needs a permission. Opening the chat takes these away on every device of theirs, and a chat that is open in front of them never gets one. Pointing at a chat isn't opening it.
- Somebody else's chat has no mark: its answers are news to the person who asked.
- Chats from before this was added count as read.
- While the Agent works, a silver light passes over the chat's name from left to right. For someone who asked for less motion the mark says it alone.
- While it works, the Agent's line with what it is doing, the time and Stop is the last thing in the answer, under the newest step.
- The time of a message is at its right edge, after Copy. "Jump to latest" is a round button at the side, clear of the text.

## 62.7 An address says the step it is at

- A new address's DNS is looked up during its deploy, not at the next check five minutes later.
- On the project's map its card says "Looking up DNS", "Needs DNS record" with the record, "Assigning HTTPS", then "Live"; or what is wrong: "HTTPS failed", "HTTPS paused", "HTTPS delayed", "DNS lookup failed", with the reason. "No HTTPS yet" shows for one that is older than 10 minutes and still has the router's own certificate. It never says only "Checking…".
- The open page follows it: every 4 seconds while something is going on, every 15 seconds while it waits for a person. `GET /services/:id/hostnames?check=1` looks at the DNS and the certificate again, at most once in 4 seconds for each address, however many pages ask. The page draws itself again when the step changes, not under an open menu or dialog.

## 62.8 Pages

- **Service Overview**: the last deploy is one line that glides when it doesn't fit, and **Server** names the server it runs on, on one line with no icon; a Compose service has it in its title's line. For people who may open the Servers page, the name opens that server's window (`/servers?server=<id>`). This replaces the rule that a service's Overview doesn't name its server; the project's own pages still don't ([33](33-rollbacks-and-previews.md) 33.2a).
- **Deployment page**: Copy and Visit are right beside the address. Find in logs and Copy are on the line of the Build logs heading, at its right.
- **Fields with suggestions** (a branch, a repository, an address in a firewall rule) open the console's own list with everything in it, narrowed by typing. What isn't in the list can still be typed.
- **Create a new application**: "Overview" is at the left edge of the page.
- **Account menu**: the person's own row highlights like the others.

- **A page that draws itself again** (62.7, [05](05-projects-environments-variables.md) 5.2) keeps a menu that was opened while the new page was on its way, as it keeps folds and what is typed.
- **SSH keys**: a line and a gap keep the table clear of the switch above it.

## 62.9 What runs on a server

A server's window lists its services under Connection: name, type, project and environment, and the status, which stays current while it is open. Each opens the service. People see the services they were given.

## 62.10 The Domains page

- "Last refreshed 8:23 PM · 3 min ago" and a refresh button are in the title bar beside **Add domain**. Phones have the button alone.
- The search and the filter are on the switch's line, at its right.
- **DNS for each server** is one closed line: its title with an ⓘ (automatic hostnames, and how certificates work), and at the right end where things stand, like "2 waiting for DNS · 1 ready", with a chevron. Opened, it has a line for each server, its name and its status, and each of those opens the same way: the sentence that says what to do, the record, where it goes, **Check again** and, where services have none, **Give N a hostname**. Someone's only server is open with the card. What was opened stays open through Refresh and Check again.
