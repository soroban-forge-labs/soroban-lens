# Encrypting data at rest

Soroban Lens stores indexed events in a local database. The store contains contract event payloads, decoded values, transaction hashes, cursors, and contract specs. Lens does not implement application-level database encryption itself, so operators should protect the data at rest with the platform they run it on.

This guide covers the practical options and what each one protects against.

## What needs protection

Depending on your backend:

- **SQLite**: the main database file (`LENS_DB_PATH`, default `./data/lens.db`), its WAL file (`.db-wal`), and any backup/export files you create.
- **Postgres**: the database's data directory / managed storage volume, plus dumps, WAL archives, and replicas.

Also protect:

- backup files created by `lens backup`
- NDJSON exports created by `lens export` (they contain the same event data in plain text)
- `.env` / config files that may contain RPC credentials

## Option 1: Encrypted volume for SQLite (recommended for single-node)

Run Lens on an encrypted filesystem or block volume and place `LENS_DB_PATH` on it.

Examples:

- Linux: LUKS/dm-crypt, encrypted cloud disk, or a filesystem with encryption enabled
- Docker/Kubernetes: an encrypted persistent volume provided by the platform
- Managed VMs: provider-managed encrypted boot/data disks

**Protects against**

- someone reading the raw disk after a lost laptop, disk replacement, snapshot leak, or offline volume copy
- accidental exposure of data from decommissioned storage, when the provider/media sanitization relies on encryption keys being destroyed

**Does not protect against**

- an attacker who already has access to the running host/container and the mounted filesystem
- SQL-level access through a leaked Postgres credential or exposed admin tool
- data copied out by the application/operator (exports, backups, logs, metrics labels, screenshots)
- memory dumps of a running process

**Operational notes**

- Encrypt the whole data directory, not only the `.db` file. SQLite also writes `-wal` and temporary files.
- Keep backups encrypted too. A plaintext backup defeats an encrypted primary volume.
- Use normal filesystem permissions (`chmod`/UID mapping) in addition to encryption.

## Option 2: Postgres on encrypted storage

Run Postgres with its data directory on encrypted storage.

Examples:

- managed Postgres with storage encryption at rest enabled
- self-managed Postgres on an encrypted disk/volume
- encrypted backups/object storage for dumps and base backups

**Protects against**

- offline access to the underlying database disk or storage snapshots
- physical media exposure, subject to the platform's key management

**Does not protect against**

- anyone with valid database credentials or network access to the Postgres service
- a compromised application host that can read `LENS_DATABASE_URL` / `DATABASE_URL`
- unencrypted logical dumps (`pg_dump`), replicas, or analytics copies

**Operational notes**

- Prefer TLS for Postgres connections in transit; disk encryption does not protect network traffic.
- Restrict database network access and rotate credentials.
- Encrypt and access-control dump files and WAL archives.

## Option 3: Platform-managed key management

Most cloud providers combine encrypted storage with a key management service (KMS).

Use this when you need:

- centralized key rotation/auditing
- separation between storage admins and key admins
- compliance controls around key lifecycle

Lens does not need any code changes for provider-managed encryption.

## What encryption at rest does not solve

Encryption at rest is necessary for many deployments, but it is only one control:

- **Access control**: limit who can read the DB file/volume/database.
- **Secrets**: keep RPC headers and DB URLs out of logs and public configs.
- **Backups/exports**: treat `lens backup` and `lens export` output as sensitive.
- **In transit**: use HTTPS/TLS for RPC and Postgres connections.
- **Retention**: prune data you no longer need (`lens prune` / size-based retention) to reduce exposure.
- **Host security**: patch the host, lock down shell/container access, and avoid running as root where possible.

## Recommended setup

For a small deployment:

1. Put `LENS_DATA_DIR` / the SQLite DB on an encrypted volume.
2. Restrict filesystem permissions to the Lens user.
3. Store backups on encrypted storage.
4. Keep `.env` private; it may contain RPC auth headers.

For a shared/production deployment:

1. Use Postgres on encrypted storage (or a managed Postgres service with encryption at rest).
2. Require TLS to Postgres and the RPC provider.
3. Restrict DB credentials to the indexer/API.
4. Encrypt backups/dumps and define retention for them.
5. Use `lens export` only when needed, and handle NDJSON exports as sensitive data.
