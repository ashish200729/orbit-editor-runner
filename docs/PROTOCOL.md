# Protocol (`orbit-runner-protocol/1`)

All WebSocket messages are JSON envelopes:

```json
{
  "protocol": "orbit-runner-protocol/1",
  "type": "task.create",
  "id": "<uuid>",
  "ts": 1710000000000,
  "payload": {}
}
```

## Message types

### Handshake / auth

| Type | Direction | Purpose |
|------|-----------|---------|
| `hello` | C→R | Client identity |
| `welcome` | R→C | Runner id, capabilities, `uiLabel: "Self-hosted Runner"`, `transportMode` |
| `pair.redeem` | C→R | One-time 8-char code + device name |
| `pair.result` | R→C | `deviceId` + `credential` |
| `auth` | C→R | Present device credential |
| `auth.result` | R→C | ok / error |
| `heartbeat` / `heartbeat.ack` | both | Liveness + capability advertisement |
| `capabilities.negotiate` / `capabilities.result` | both | Feature negotiation |

### Tasks

| Type | Direction | Purpose |
|------|-----------|---------|
| `task.create` | C→R | prompt, model selection, git spec |
| `task.created` | R→C | task id + state |
| `task.accept` | C→R | optional explicit accept |
| `task.lease` / `task.lease.renew` | both | lease id + fence token |
| `task.cancel` | C→R | cancel |
| `task.subscribe` / `task.unsubscribe` | C→R | durable live subscription and inclusive replay cursor |
| `task.snapshot` | R→C | current state, error, sequence, pending approval |
| `task.state` | R→C | state transition |
| `task.event` | R→C | sequenced event |
| `event.ack` | C→R | acknowledge seq |
| `event.replay` | C→R | replay from `fromSeq` |
| `approval.request` / `approval.response` | both | ASK policy |
| `provider.catalog.request` / `provider.catalog.response` | both | Non-secret provider/model catalog |
| `provider.provision.request` / `provider.provision.result` | both | Copy BYOK credentials + models from editor |
| `provider.revoke.request` / `provider.revoke.result` | both | Remove provider from runner |
| `provider.probe.request` / `provider.probe.result` | both | Probe local models on runner host (Ollama / vLLM / LM Studio) |
| `model.resolve.request` / `model.resolve.result` | both | Preflight provider + model before `task.create` |
| `error` | R→C | structured error |

## Task states

`CREATED` → `QUEUED` → `ASSIGNED` → `PROVISIONING` → `PREPARING_WORKSPACE` → `RUNNING` ⇄ `WAITING_FOR_APPROVAL` → `FINALIZING` → `COMPLETED`

Terminal / interrupt: `FAILED`, `CANCELLING` → `CANCELLED`, `TIMED_OUT`, `LOST`

## Capabilities (v1)

Unsupported (negotiate to false): `browser`, `computer_use`, `semantic_search`, `local_workspace_transfer`.

Supported: `git_github`, `git_gitlab`, `git_push`, `shell`, `file_tools`, `provider_sync` (editor-push BYOK sync for all copyable providers).

## Git v1

Only HTTPS remotes on `github.com` / `gitlab.com`. Editor tasks pin the live remote branch SHA. A `parentTaskId` continues a completed task in the same remote workspace and immutable base.

### Handoff artifacts (after COMPLETED)

| Event kind | Purpose |
|------------|---------|
| `artifact.branch` | `{ name, baseCommit, headCommit?, baseBranch?, pushed, reason?, hasChanges? }` — auto branch `orbit/<shortId>` |
| `artifact.pr` | `{ url, kind: 'compare'\|'pull_request', baseBranch, headBranch }` when push succeeded |
| `artifact.patch` | `{ baseCommit, patch, truncated, exitCode }` — Apply locally fallback (≤1 MiB) |

Finalize (branch/commit/push) runs on the **runner host** bind-mounted workspace so host credentials can push without giving the task container network or secrets.
