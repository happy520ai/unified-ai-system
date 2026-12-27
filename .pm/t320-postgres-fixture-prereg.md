# F-079 disposable PostgreSQL fixture preregistration

- **Purpose:** run the 13 PostgreSQL integration files against a disposable, loopback-only PostgreSQL cluster.
- **Cluster location:** outside the repository, under a unique `/dev/shm/uai-f079-postgres-*` tmpfs path in WSL.
- **Authentication:** trust-only fixture role `gateway_test`; no existing credentials are read or printed.
- **Port:** auto-selected from `55443..55542`; port `5432` is rejected.
- **Database lifecycle:** each pass creates a fresh cluster, uses only its new default `postgres` database, then stops and removes the whole cluster. No development database is reused.
- **Execution:** two serial runs with `AI_GATEWAY_TEST_MAX_WORKERS=1`, Vitest `--maxWorkers=1`, integration statement timeout `30000ms`, Agent Registry and Workforce control test timeout `180000ms`, and `AI_GATEWAY_TEST_POSTGRES_URL` scoped only to the Vitest child process.
- **Cleanup gate:** `pg_ctl ... stop`, assert the port is no longer reachable, remove the cluster directory, and assert removal.
- **Evidence boundary:** this proves local PostgreSQL behavior on the installed server version only. It does not prove PostgreSQL 17 parity, CI execution, cross-host HA, real provider quality, Windows client deployment, external runner/SAML/payment integrations, or independent security assurance.
- **Safety:** the fixture refuses an inherited `AI_GATEWAY_TEST_POSTGRES_URL`, refuses an existing data directory, and refuses the development port 5432.
