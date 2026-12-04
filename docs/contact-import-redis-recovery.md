# Contact import Redis recovery

## Incident: 4 December 2026

Contact imports returned `Contact import processing is temporarily unavailable. Please try again shortly.` because the API could not connect to its Redis queue. After the VPS reboot, the obsolete Docker `soft7-redis` container failed with `RWLayer unexpectedly nil`. The API and worker still used its unreachable bridge address, `172.20.0.2`. API health can remain green during this failure because `/health` checks PostgreSQL, not Redis.

Recovery uses the original Redis RDB snapshot, backed up under `/root/soft7-import-recovery-20261204`, in a dedicated Kubernetes `incoming-redis` deployment. The separate existing Kubernetes `soft7-redis` instance contains different data and must not be substituted for this queue store.

The recovered Redis uses:

- Service DNS `incoming-redis.default.svc.cluster.local` for both API and worker.
- Persistent host directory `/var/lib/soft7/incoming-redis`, pinned to node `gqozk59ufa`.
- One replica with a `Recreate` deployment strategy.
- AOF persistence with `appendfsync everysec` and `maxmemory-policy noeviction`.
- The existing queue authentication and database number, with credentials supplied through Kubernetes Secrets.

The host directory survives pod replacement; it does not provide redundancy against loss of the VPS or its disk. Maintain backups outside that directory. With `everysec`, an abrupt failure can lose approximately the most recent second of writes.

## Safe restore sequence

1. Keep an immutable copy and checksum of the source snapshot. Confirm its Redis version, database identity and expected queue contents. Keep application clients disconnected during restoration.
2. Copy the RDB into the dedicated data directory with the correct ownership. Start Redis with AOF disabled and confirm the snapshot loaded successfully. Inspect queue counts and pending work before allowing consumers to resume.
3. Enable AOF on the running, restored server with `CONFIG SET appendonly yes`. Wait for `aof_rewrite_in_progress` to become `0` and `aof_last_bgrewrite_status` to report `ok`. Persist the final AOF configuration, including `appendfsync everysec`.
4. Perform a controlled Redis restart while clients remain disconnected. Verify the data reloads and persistence reports no errors before changing application connections.
5. Update only `REDIS_HOST` in the current API and worker deployment specifications, preserving their current images, secrets, volumes and other settings. Verify both API replicas can reach Redis, the worker is ready, and the shared upload directory is accessible.

Do not enable AOF merely by changing startup configuration before loading the RDB. Follow the [Redis procedure for switching from RDB to AOF](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/).

Do not apply `deploy/kubernetes/production-runtime.json` wholesale to production: it contains historical image and environment references. Its Redis host entries document the stable service address; use targeted changes against the current live deployment.

## Verification and rollback

### Campaign capacity follow-up

After queue restoration, four large campaigns from one account occupied all four global campaign consumer slots. Another account's 90-recipient campaign was waiting sixteenth in the shared queue, despite having no active campaign itself. The workers were processing messages normally; this was capacity contention, not an import or Redis failure.

Added `incoming-campaign-worker`, recorded in `deploy/kubernetes/incoming-campaign-worker.json`, using the same deployed backend image and Redis configuration. It consumes only campaign jobs, with readiness/liveness checks and graceful draining. It does not start the combined worker's other consumers or schedulers. Its database pool is limited to eight connections; existing Redis-backed per-user campaign limits, recipient locks and sender pacing remain in effect across both workers.

The affected campaign completed at 2026-12-04 04:32:37 UTC with 90 recipients marked `sent`, approximately 34 seconds after starting. This confirms dispatch, not delivery/read receipts. Main worker and Redis were not restarted for this capacity change. Runtime backup and deployment manifest: `/root/soft7-campaign-capacity-20261204`.

The added consumer increases shared capacity but does not implement guaranteed per-account fairness under arbitrary future load. When updating backend images, update both `incoming-worker` and `incoming-campaign-worker`. To remove this capacity, scale only the dedicated deployment to zero and let its graceful drain finish; do not delete active queue jobs.

Live recovery verified on 4 December 2026:

- Both API replicas, the combined worker and the recovered Redis deployment were ready. Public API `/health` returned HTTP 200.
- Redis restored 202 unexpired keys, enabled AOF successfully, and reloaded all 202 keys after a controlled pod replacement before clients were switched.
- The deployed `ensureContactImportQueueReady` passed in each API replica. A synthetic job with a nonexistent import ID reached the actual import worker and received the expected account-scope rejection before contact writes or file reads. The synthetic job was removed afterward.
- API and worker could access their shared uploads directory. No new Redis network/authentication errors or container restarts appeared during the initial observation period.
- The stopped Docker Redis container's restart policy was changed to `no`; its original volume and snapshot were retained.
- Removed 5.29 GB of unused BuildKit cache older than 24 hours from the dashboard candidate builder. Root filesystem available space increased from approximately 47 GiB to 52 GiB; application volumes and images were not pruned.

`deploy/kubernetes/incoming-redis.json` records the final live Service and Deployment. It requires the existing `incoming-redis-auth` Secret (`REDIS_PASSWORD` key) and the restored host directory; it is not a standalone restore procedure. Do not commit credential values.

Redis connectivity and a queue-consumer smoke check establish that import processing is available; they do not prove that a customer file was successfully imported. Record any actual import result separately. Do not send WhatsApp messages or replay customer campaigns as a health check.

Inspect restored active, waiting and delayed jobs before resuming consumers. A snapshot may contain jobs with expired locks; do not clear queues or automatically replay failed imports or messages during recovery.

Before rollback, stop new writes, allow active work to drain where possible, and back up the latest Redis data and current Kubernetes specifications. The original Docker RDB becomes stale once the recovered store accepts writes. Restoring that old snapshot would discard newer queue state; any replacement store must receive the latest consistent backup. Keep the obsolete Docker Redis disabled so it cannot become a competing queue store.
