# Installation

## Requirements

- Node.js **20.18.2** (see `.nvmrc`)
- Git (for workspace clone)
- Docker Engine (recommended for task isolation)

## Local (npm)

```bash
cd orbit-runner
nvm use
npm install
cp .env.example .env
npm run dev
```

Open `http://127.0.0.1:7420`, set dashboard password, add provider keys, generate pairing code.

## Docker Compose

```bash
cd orbit-runner
cp .env.example .env
# Set ORBIT_RUNNER_WORKSPACES_HOST_DIR in .env to an absolute host directory.
mkdir -p /srv/orbit-runner/workspaces
# If you use another path, use the same path in .env.
docker compose up --build -d
```

Volumes:

- `runner-data` → `/data` (SQLite and encrypted configuration)
- `ORBIT_RUNNER_WORKSPACES_HOST_DIR` → `/workspaces` (cloned task workspaces; the host
  Docker daemon must be able to bind this same absolute source into task containers)
- Host `docker.sock` → daemon only (see security notes)

## Configuration

| Variable | Default | Meaning |
|----------|---------|---------|
| `ORBIT_RUNNER_DATA_DIR` | `./data` | Persistence root |
| `ORBIT_RUNNER_WORKSPACES_DIR` | `<data>/workspaces` | Workspace path as seen by the runner process |
| `ORBIT_RUNNER_WORKSPACES_HOST_DIR` | same as workspace dir | Host-visible bind source; required for Docker Compose |
| `ORBIT_RUNNER_HTTP_PORT` | `7420` | Dashboard |
| `ORBIT_RUNNER_WS_PORT` | `7421` | Protocol WS |
| `ORBIT_RUNNER_BIND` | `127.0.0.1` | Bind address |
| `ORBIT_RUNNER_MASTER_KEY` | auto-file | Encryption key (hex) |
| `ORBIT_RUNNER_SESSION_SECRET` | auto-file | Auth pepper |
| `ORBIT_RUNNER_MAX_CONCURRENT_TASKS` | `2` | Concurrency |
| `ORBIT_RUNNER_TRUST_REPOSITORY_CONFIG` | `false` | Explicitly trust `.orbit/runner.yaml` setup/env/network configuration |
| `ORBIT_RUNNER_DASHBOARD_SETUP_TOKEN` | unset | Required bootstrap token for non-loopback initial setup |

## Pairing from Orbit Editor

1. Runner dashboard → Generate pairing code  
2. Editor → **Self-hosted Runner** → enter code  
3. No Orbit account required for direct/LAN  

## Reverse proxy (optional)

Terminate TLS in front of HTTP `7420` and WS `7421` for remote access. Orbit Editor rejects
unencrypted `ws://` runner URLs unless they are loopback; use `wss://` even when a VPN protects
the network path, because provider provisioning sends credentials over the paired transport.

## Do not rebuild while tasks are running

`docker compose up --build` and `docker stop` send **SIGTERM** to the runner. That ends every
in-flight task (they fail with a clear “runner stopped” message — they are **not** cancelled
from Orbit). Prefer:

```bash
docker compose up -d          # no rebuild
# or
docker compose logs -f        # Ctrl+C here only stops following logs; the container keeps running
```

Compose uses `stop_grace_period: 2m` so a deliberate stop can drain containers before Docker
SIGKILLs the process.
