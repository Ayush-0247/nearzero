# 53. Backups you can trust (2026-12-27)

A backup that never ran, or that can't be restored, is found out on the worst day. Until now Nearzero said when a backup failed, and nothing more: a backup that didn't run at all was silent, nobody knew whether a file could be restored, and the only restore was over the live database. This file adds a warning when a backup is late, a weekly restore test, and a restore into a new copy. It builds on [08-databases.md](08-databases.md) 8.3 and [17-backup-destinations.md](17-backup-destinations.md).

## 53.1 Late backups

- A schedule is **late** when a run was due more than one hour ago and no run of it has finished since. It counts from the moment its last run finished, or from when the schedule was added, switched on or given another time, whichever is newest. When the server's time zone changes, every schedule's next run moves with it and counts from that moment.
- A run that failed isn't late: it already sent its own message, and the next one is counted from there. A run that was cancelled doesn't count.
- A schedule isn't late while it is paused, or while a backup or restore of its service is running: the due run starts when that one ends, and isn't late in the moment between the two.
- A backup that fell due while Nearzero was stopped is still not started by itself ([30](30-parity-round-2.md) R3-30). It is late one hour after its time, so the person hears about it once Nearzero is back.
- One message is sent for each late run, through the channels that already get "Database backup" or "Volume backup". There is nothing to switch on. The message says when the backup was due, in the server's time zone. A custom webhook gets it with `status` "error" and its own title, not 0.1.x's "Database Backup Failed"; the same goes for a failed restore test.
- The Backups tab shows "Late" on that schedule with the time it was due. The next run that finishes clears it.
- The check runs with the backup scheduler, every five minutes. Nearzero can't send anything while it is stopped itself.

## 53.2 Restore tests

A restore test proves that a backup file can be read and loaded. It never touches the live database.

**Databases** (Postgres, MySQL, MariaDB, MongoDB, libSQL), on the service's own server:

1. The file is read from its destination once, whole, as a restore does.
2. Nearzero starts a second database from the same image, with a password of its own, on a network of its own that nothing else joins, with no public port.
3. The backup is loaded into it with the same steps a restore uses.
4. The tables (MongoDB: collections) are counted. A libSQL backup of a data folder is unpacked before its database starts, and the tables of every namespace in it are counted; a namespace that can't be read fails the test.
5. The second database, its data and its network are deleted, whether the test passed or not.

**Volumes** (apps, Compose services, Redis): the archive is read from its destination whole and every file in it is listed. It isn't unpacked, so it needs no disk.

- **When**: once a week, right after a backup of the schedule succeeded, when its last test is more than six and a half days old. A schedule that runs less often is tested after every backup.
- **On for new schedules**, off for those that existed before this version, with one switch in the schedule's form: "Test a restore every week".
- **By hand**: "Test restore now" in the schedule's menu, for whoever may run the backup. It tests the schedule's newest file, and is offered once the schedule has run.
- **It gives way to everything else.** One test runs at a time on a server. A test never makes a backup or a restore wait, and doesn't wait for them. The second database may use 512 MB of memory (Postgres, libSQL) or 1 GB (MySQL, MariaDB, MongoDB), a quarter of the usual share of the processor, and is the first thing the system stops when memory runs out.
- **It never fills a server.** Before the second database starts, the server must have free disk for three times the size of the unpacked dump and 1 GB more, and 256 MB of memory beyond what that database may use. Otherwise nothing is started and the test ends as **Not tested**, with the reason in one sentence. The same goes for a second database that doesn't start. While that database is there, the server's free disk is read every two seconds: under 512 MB the test stops, everything it made is deleted and it ends as Not tested. A load that fails because the disk filled up is never taken for a bad backup.
- **The second database is set up for the load.** It gets the variables the service's own database was made with (`POSTGRES_INITDB_ARGS`, the locale, the time zone), because they decide what it can load, and none of the service's others. MySQL and MariaDB run without their binary log, which would write everything a second time.
- **Results**: Passed, with what was found ("12 tables, 48.0 MB"); Failed, with the reason; Not tested, with the reason. A failed test sends a message through the channels that get the backup's own messages. A passed test and one that couldn't run send nothing.
- A file that Keep N deleted while it was tested isn't a failure: the test ends as Not tested.
- **It is never taken for the live database.** The second database and a backup's helpers run the service's own image, and Docker hands a container its image's labels, the service's id among them. The runner blanks those labels, and the control plane leaves such containers out wherever it looks for a service's own: a restore, a backup, the logs, the terminal, a deploy or the health watch started during a test goes to the live database.
- What a runner that stopped halfway left behind is removed when it starts again, before it takes any work: the second database with its data and its network, and the helpers of every backup, restore and test, which hold the destination's keys, with their scratch volumes.
- **A Nearzero that restarts doesn't end a test, a backup or a restore.** Its server goes on with the work, and Nearzero follows it again once that server is connected, for which it waits up to a minute.

## 53.3 Roles in a Postgres backup

A Postgres dump names the roles that own things or were granted something, and doesn't create them. Loaded into another server, a dump that names a missing role fails. Before a restore test or a restore into a new copy, Nearzero reads the role names from the backup itself (owners, grants, default privileges, policies and user mappings, never a table's rows) and creates the missing ones in the new database, without a password and unable to sign in. So the load doesn't depend on the live database, which may be gone or may have dropped a role that an older backup still names. The live database's other roles are created too when it can be asked.

## 53.4 Restore into a new copy

For databases, Restore offers two choices once a backup is picked:

- **Into a new database** (the first choice): Nearzero adds a database to the same environment, on the same server, with the same image and settings, its own passwords, its own data and its own public port. It deploys it and loads the backup. The live database isn't touched, so nothing has to be typed to confirm. The name starts as "<name> copy" and can be changed.
- **Over this database**: as before, with the service's name typed to confirm.

- It needs the right to restore the service, to use the destination, and to add services to the environment and deploy them. Without the last two only the second choice is offered.
- For a database on the Nearzero host itself it is offered only while apps may run there ([58-one-server.md](58-one-server.md)).
- The service's own variables are copied only for someone who may read them. A libSQL replica's copy is a primary of its own.
- The new database isn't added to the project's other environments, and gets no backup schedule.
- MySQL with a binary log refuses a stored function that doesn't say what it reads, unless `log_bin_trust_function_creators` is on. In a new database it is on while the backup is loaded, and off again after.
- The same request sent twice at once, with one `Idempotency-Key`, adds one database.
- The run belongs to the new database: its log says when it is waiting for the new database to start, and it is listed under the new database's Recent restores. When the new database can't be deployed, the restore fails with that reason, and the database stays so its deploy log can be read.
- A file still has to be one of the service it was picked from ([24-known-gaps.md](24-known-gaps.md) G2). The control plane checks that before the copy is made and again before it is loaded.

## 53.5 What it isn't

- A test shows that the file loads. It doesn't know whether the data in it is the data you expect.
- A volume's test reads the archive to its end. It doesn't start an app on it.
- Restoring a volume into a new copy isn't offered yet.

**Acceptance**

- A daily backup that didn't run sends one message, and the tab says Late until one runs. A backup that failed sends its failure and no late message.
- A Postgres backup is tested against a real server: the test counts its tables, the live database is the same before and after, and no container, volume or network of the test is left. A damaged file fails the test. A server without enough disk ends as Not tested and starts nothing.
- A database restored into a new copy holds the backup's data while the live one keeps its own.
- A member who may not add services to an environment can't restore into a new copy there.
