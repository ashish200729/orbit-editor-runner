# Orbit Runner (`@orbit/runner`)

**Self-hosted remote agent runner for [Orbit Editor](https://github.com/ashish200729/orbiteditor).** Run AI coding agents on your own machine or server — your code, your provider keys, your infrastructure. The runner drives the **full agent loop** (model calls + tool execution) inside isolated Docker containers; Orbit Editor is just the control UI. Tasks keep running even if the editor disconnects.

> **UI label:** `Local | Self-hosted Runner` (never "Cloud").
> **Protocol:** `orbit-runner-protocol/1` · **License:** Apache-2.0 · **Runtime:** Node.js 20

---

## Why self-host?

- **Your keys stay put.** BYOK provider API keys are encrypted at rest on the runner (AES-256-GCM) and never sent to the editor or Orbit's cloud. Task payloads carry only `providerId` + `modelId`.
- **Your code stays put.** Repos are cloned and edited on the runner host. Only redacted event streams and a final branch/patch/PR handoff leave the machine.
- **No Orbit login required** for direct/LAN pairing — a one-time pairing code issues a long-lived device credential.
- **Durable tasks.** The editor may disconnect; the runner continues, and the editor reconnects and replays events from where it left off.

## How it works

```
Orbit Editor  ── pairing / task control (WebSocket, orbit-runner-protocol/1) ──▶  Orbit Runner daemon
     ◀──────────── redacted event stream (seq-acked, replayable) ──────────────  (your host)

Orbit Runner  ── clones repo ──▶ workspace ──▶ agent loop + tools in a non-root Docker container
            ── host-side finalize ──▶ branch → commit → optional push/PR → patch artifact
```

1. **Pair** the editor with a one-time code from the dashboard → the runner issues a device credential.
2. **Copy a provider** to the runner (confirm once). Keys are encrypted at rest; the editor only ever sends a model *selection*.
3. **Submit a task.** The runner queues, leases, provisions a container, clones the repo, and runs the agent loop.
4. **Approve** sensitive actions (`ASK` permissions) from the editor; the task pauses in `WAITING_FOR_APPROVAL`.
5. **Hand off** the result: the runner commits to an `orbit/<id>` branch and, if the repo is allowlisted, pushes it and opens a PR — or emits a patch you can apply locally.

## Quick start

### Option A — Node.js

Requires Node.js **20.18.2** and Docker (for task isolation).

```bash
nvm use                # 20.18.2
npm install
cp .env.example .env   # review settings; secrets auto-generate into ./data on first run
npm run build
npm start              # or: npm run dev  (tsx, no build step)
```

- Dashboard: `http://127.0.0.1:7420`
- WebSocket: `ws://127.0.0.1:7421/ws`
- Health: `GET /healthz`

### Option B — Docker Compose

```bash
cp .env.example .env
# In .env set ORBIT_RUNNER_WORKSPACES_HOST_DIR to an absolute host path and
# generate ORBIT_RUNNER_DASHBOARD_SETUP_TOKEN (openssl rand -hex 32)
docker compose up --build -d
```

The daemon runs as a **non-root** user and publishes ports on **loopback only**. Put an authenticated TLS reverse proxy in front for remote access. See [docs/INSTALLATION.md](docs/INSTALLATION.md).

> **Trust decision:** the compose file mounts `docker.sock` into the **runner daemon** so it can create task containers. That is host-equivalent for the operator. **Task containers never receive `docker.sock`.**

### Pair an editor

1. Open the dashboard and set a password (first run; bootstrap token required when not on loopback).
2. Click **Generate pairing code** (8 chars, 10-minute TTL).
3. In Orbit Editor, choose **Self-hosted Runner** and redeem the code.
4. Done — the runner issues a device credential. No Orbit login needed for direct/LAN mode.

## Models (BYOK)

1. Configure an OpenAI-compatible provider in Orbit **Settings → Models** (OpenAI, OpenRouter, Groq, …).
2. After pairing: **Settings → Self-hosted Runners → Copy provider to this runner** (confirm once).
3. Pick the model in Orbit's normal Chat model picker and submit.

Remote tasks send only `providerId` + `modelId`. **Orbit Provider / subscription OAuth models and native Anthropic are not available on the self-hosted runner in v1** — use a BYOK / OpenAI-Compatible model.

## Handoff after a completed task

When a task completes, the runner (on the host workspace) creates `orbit/<shortTaskId>`, commits the agent's changes, and pushes the branch **only if** the repo is listed in `ORBIT_RUNNER_CREDENTIALED_REPOSITORIES` and host git credentials work. It then emits `artifact.branch` / `artifact.pr` / `artifact.patch`, and the editor offers **Open PR**, **Checkout locally**, and **Apply locally**.

```bash
# .env on the runner host
ORBIT_RUNNER_CREDENTIALED_REPOSITORIES=https://github.com/your-org/your-repo
# then, on the host: gh auth setup-git   (or another non-interactive credential helper)
```

## Security overview

| Topic | Behavior |
|-------|----------|
| Keys at rest | AES-256-GCM (scrypt-derived key), auto-generated `.master-key` (0600) |
| Pairing | One-time 8-char code → long-lived device credential (HMAC-hashed at rest) |
| Tasks | Non-root, non-privileged Docker; dropped caps; read-only rootfs; mem/CPU/PID limits; no `docker.sock` |
| Network | Task egress `none` by default; SSRF guard blocks cloud-metadata/link-local provider endpoints |
| Logs | Secrets redacted before event persistence/streaming (patterns + per-task API key) |
| Git | Host git always runs with hooks disabled; credentials only for allowlisted repos |
| Repo config | `.orbit/runner.yaml` setup/env/network is inert unless the operator opts in |
| Auth | Dashboard password; per-device credentials for the protocol; pairing rate-limited |

**Read before exposing beyond localhost:** [SECURITY.md](docs/SECURITY.md) · [THREAT_MODEL.md](docs/THREAT_MODEL.md) · [TRUST_BOUNDARIES.md](docs/TRUST_BOUNDARIES.md) · [KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md)

## Configuration

All settings are environment variables (see [.env.example](.env.example)). Key ones:

| Variable | Default | Purpose |
|----------|---------|---------|
| `ORBIT_RUNNER_BIND` | `127.0.0.1` | Bind address. Non-loopback ⇒ provider-origin policy defaults to `allowlist` |
| `ORBIT_RUNNER_HTTP_PORT` / `ORBIT_RUNNER_WS_PORT` | `7420` / `7421` | Dashboard / WebSocket control plane |
| `ORBIT_RUNNER_DATA_DIR` | `./data` | SQLite DBs, encrypted secrets, workspaces (0600/0700) |
| `ORBIT_RUNNER_MASTER_KEY` | auto-gen | Encrypts provider keys at rest (set explicitly for production) |
| `ORBIT_RUNNER_MAX_CONCURRENT_TASKS` | `2` | Concurrency cap for the agent loop |
| `ORBIT_RUNNER_CREDENTIALED_REPOSITORIES` | — | Exact HTTPS repo URLs allowed to use host git credentials |
| `ORBIT_RUNNER_PROVIDER_ORIGIN_POLICY` | `trusted`/`allowlist` | Which BYOK provider endpoints provisioning may use |
| `ORBIT_RUNNER_TRUST_REPOSITORY_CONFIG` | `false` | Allow `.orbit/runner.yaml` to run setup/env/network |

## Documentation

- [ARCHITECTURE.md](docs/ARCHITECTURE.md) — roles, control/data plane, persistence, isolation
- [PROTOCOL.md](docs/PROTOCOL.md) — the `orbit-runner-protocol/1` message spec
- [INSTALLATION.md](docs/INSTALLATION.md) — full install & reverse-proxy guidance
- [SECURITY.md](docs/SECURITY.md) · [THREAT_MODEL.md](docs/THREAT_MODEL.md) · [TRUST_BOUNDARIES.md](docs/TRUST_BOUNDARIES.md)
- [KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) · [RELEASE_READINESS.md](docs/RELEASE_READINESS.md)

## Development

```bash
npm test             # vitest (239 tests)
npm run typecheck    # tsc --noEmit
npm run build        # tsc → dist/
npm run dev          # tsx, no build step
```

## License

[Apache-2.0](LICENSE) © Orbit
