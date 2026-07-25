# Architecture

## Roles

| Component | Role |
|-----------|------|
| **Orbit Editor** | Control UI: pair, create tasks, stream events, approve ASK actions. May disconnect; tasks continue on the runner. |
| **Orbit Runner** | Drives the **full agent loop** (provider API calls + tools). Stores BYO provider keys. Isolates tasks in Docker. |
| **Optional relay** (future) | Self-hostable control/relay for NAT traversal. Transport is abstracted; **v1 implements direct WebSocket only**. |

UI presentation in the editor: **Local | Self-hosted Runner** (never labeled “Cloud”).

## Control plane (direct mode)

```
Editor  ←── WebSocket (orbit-runner-protocol/1) ──→  Runner daemon
Editor  ←── HTTPS (optional dashboard for humans) ──→  Runner dashboard
```

- Pairing and task control do **not** require Orbit cloud login in direct/LAN mode.
- Heartbeats advertise capabilities; unsupported features are negotiated down.

## Data plane / agent loop

1. Editor sends `task.create` with prompt, **model selection**, and GitHub/GitLab git spec.
2. Runner queues → assigns (lease + fence) → provisions container → clones workspace → runs agent loop.
3. **Shell** tools execute inside the task container (`docker exec`). **File tools** (Read/Write/Glob/Grep) operate on the host bind-mounted workspace under the same `WorkspacePolicy` as Shell (protected paths: `.git/**`, `.orbit/**`). Host git clone/finalize is a privileged path with hooks disabled.
4. Events are appended with monotonic `seq` per task; clients `event.replay` / `task.subscribe` from `lastAckSeq` on reconnect.
5. ASK permissions pause the task in `WAITING_FOR_APPROVAL` until `approval.response`.

## Persistence

SQLite under `ORBIT_RUNNER_DATA_DIR`:

- `auth.sqlite` — dashboard password, pairing hashes, devices, sessions
- `tasks.sqlite` — task state machine + leases
- `events.sqlite` — redacted event log
- `providers.sqlite` — encrypted BYOK provider keys + model catalog (primary store)

## Isolation

- One non-privileged container per task; non-root user; memory/CPU/PIDs limits; capability drop.
- **Never** mount `docker.sock` into task containers.
- Mounting `docker.sock` into the **runner daemon** is an operator trust decision (host-equivalent). See [TRUST_BOUNDARIES.md](TRUST_BOUNDARIES.md).

## Transport abstraction

`Transport` interface (`src/transport/types.ts`) supports `mode: 'direct' | 'relay'`.  
v1: `DirectWebSocketTransport`. Relay mode is reserved for a future self-hosted control service without changing the message protocol.
