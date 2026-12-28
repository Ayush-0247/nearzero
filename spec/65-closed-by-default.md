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

**Acceptance**: after creating each of the six types without choosing anything, the server listens on no port for it, and an app on the same server connects.
