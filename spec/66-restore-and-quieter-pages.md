# 66. Backups people can restore, and pages with less on them (2026-12-29)

The owner's requests after a day with 1.4.14: nobody could see how to get a backup back, Redis was the one database whose data couldn't be backed up like the others, the Agent's page had several things in the wrong place, and too many pages explained themselves in sentences and frames. This file builds on the files it names and says what changed in them.

## 66.1 Dots

A dot before a chat's name means one thing: the Agent has something for the person that they haven't seen ([62](62-an-agent-that-keeps-asking.md) 62.6). Opening the chat takes it away. While the Agent works there is no dot, only the light passing over the name. Whose chats are listed is a dropdown of names ([61](61-calmer-settings.md) 61.1).

## 66.2 One clock

While the Agent works, one line says what it is doing, for how long, and offers Stop. The steps above it show no time of their own until they are done.

## 66.3 Repositories

- What the Agent finds in a Git account is one table in the chat: name, last change, whether it is private and, with several accounts, the account, to search and to scroll in place. The Agent never writes the names out as well.
- Where one has to be picked, repositories are always a dropdown with search, however few there are.

## 66.4 A new project, and variables

- **New project** is a button in the same row as the projects. It opens a field under the row with the repository's name to start from, and its **Create** beside it.
- **Add variable** is the console's own button, in blue.
- Once something is filled in, the names that are still empty stand out.
- What the first deploy button does is on an ⓘ at the end of the row, never between two buttons.

## 66.5 Esc

Esc stops the Agent while it works. The key is shown beside Stop when the button is pointed at or focused, and only then. A dialog, menu or picker that is open closes first.

## 66.8 Redis is backed up like the other databases

- A backup of a Redis is a snapshot of its data, `<UTC start time>.rdb.gz`, taken while it runs. Nothing is stopped.
- Its Backups tab, schedules, tests and **Restore** are the same as for Postgres, MySQL, MariaDB, MongoDB and libSQL, a restore into a new database included. This replaces the volume backups of [08](08-databases.md) 8.3 for Redis; the copies made that way can still be restored, and existing schedules save snapshots from the update on, into the same folder at the same time.
- Redis reads a snapshot only when it starts. A restore therefore loads it into a second Redis of the same image first. When it doesn't load, the database keeps running with the data it has. Only then is the database stopped, given the new data and started, and the log says how many keys it holds.
- A damaged Redis that no longer starts can be restored too.

## 66.9 The Backups tab starts with the backups

- First the **backups** themselves, newest first: when each was made, how big it is and where it is, with a **Restore** button beside it and **Show log** in its three dots. Eight are listed; **Find older backups** looks in the folder at the destination. A backup whose file was removed by "keep last N" leaves the list.
- **Restore** on a backup is settled on that backup. It asks only where the data goes: into a new database (the live one isn't touched) or over this one, which asks for the service's name.
- A backup that was just started is in the list at once and changes in place.
- Then the **schedules**, one row each, and the recent restores when there are any.
- Apps and Compose services have the same tab for their volumes.

## 66.10 What can be done with a row is in its three dots

- Every list in the console has its rows' actions in one menu, opened by three dots at the row's right end: Edit, Delete, Run now, Pause and so on. Deleting is last, in red. The menu opens with a short animation; for someone who asked for less motion it opens at once.
- A row's own main action stays a button when there is one thing people come for (Restore, Visit, Approve and Decline).
- Arrow keys move in the menu, Esc closes it, and the focus goes back to the dots. After an action the focus is on the row's dots again, or on the list when the row is gone.
- On phones the dots stay beside the row's words.

## 66.11 An app wears its framework's logo

- An app's card has the logo of its framework, or of its language, in the box at its left once a deploy has found one. Without one the box has the app's own icon. The name isn't written on the card.
- The app's Overview names the framework in the row with its status and its server.

## 66.12 A server's window

What runs on a server has its own tab, **Services**, in the switcher of the server's window. All seven tabs fit a phone.

## 66.13 Private and public, beside the address

A database's **Make public** and **Make private** are beside the line that says which it is ([65](65-closed-by-default.md) 65.1), on its Overview, not under it. The dialog that turns two-factor sign-in off has one button for each thing it does, and only the last step's is red.

## 66.14 A page's sections are cards

(1.4.15 took the edge off sections, tables and folds. The owner asked for it back everywhere on 2026-12-29.)

A section of a page, a table and a group of folds each stand in a card: a thin edge, rounded corners and the card's own fill. Tables that are the page itself (Deployments, Tasks, SSH keys, Requests) run edge to edge. A choice between a few fixed values is a dropdown; radio cards stay where each choice needs its own explanation.

## 66.15 Said once, and only what is needed

- Pages don't explain themselves in sentences under their headings. What a page or a setting is about is on the ⓘ beside its heading.
- Nothing is said twice on one page: a deployment that serves visitors is **Active** and not also "Live"; a database's port and container name are under Settings.
- Roles and policies are one row each with who has them, and open on what they allow.
- Errors, warnings, what a person has to do next and what can't be undone stay in sight.
- **Analytics** ([35](35-comfort-and-previews.md) 35.3): the search, the switch between Overview and Requests, the time and Filters are one line, the switch small and to the right of the search. On phones the search and the switch share the first line and the rest is on the second.
- A request's second line on a phone stays one line: the service, the country's flag and code, and how long it took. A long service name is cut.
- The Compose preview names the options an administrator has to approve once, with what to do about them under the list.
- A page that refreshes itself never calls back somebody who is leaving it: once the next page is on its way, the refresh is dropped. Nor does it fold away a form that is being typed in.

## 66.16 A stopped database stays stopped

When a server restarts, Nearzero starts what ran before ([46](46-first-deploy-and-server-restarts.md) 46.7). A container that Nearzero stopped is taken out of that list before it is stopped, not with the next report, so a server that loses power in the middle of a deploy never gets the database from before beside the new one. Of two containers that both ran for one database, only the newest is started.

## Acceptance

- Each of the six databases: back up, change the data, restore over it, restore into a new one, and refuse a file that is cut short or of another kind, against the real images.
- The Backups tab lists a backup by hand and one by a schedule, and Restore opens on the one it was pressed on.
- No list row in the console has a loose Edit or Delete button; every row's menu works with the keyboard.
- No page has a sentence under its heading that the ⓘ could hold (unit test over the pages); every section has its card's edge.
- Analytics' toolbar is one line from 640px up and two on a phone, with nothing wider than the screen.
- A link clicked while the page wants to redraw itself is followed.
- A server that restarts right after a database's container was stopped doesn't start that container again.
