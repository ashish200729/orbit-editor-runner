# Known limitations (v1)

## Unsupported capabilities

Negotiated as unavailable:

- `browser`
- `computer_use`
- `semantic_search`
- `local_workspace_transfer` (no shipping local workspace tarball to runner)

## Git

- Only **GitHub** and **GitLab** HTTPS remotes (`github.com` / `gitlab.com`)
- No arbitrary git hosts, SSH remotes, or sparse partial clones beyond shallow/default

## Isolation

- Docker is **required** by default. Local process isolator is only available with `ORBIT_RUNNER_ALLOW_LOCAL_ISOLATOR=true` (dev only) — reduced isolation; never use in production
- Network policies are coarse (`none` / bridge); `dns-https` currently maps to Docker bridge (same as `all` — not a fine-grained DNS allowlist). Treat `dns-https` as unrestricted bridge egress until a real egress proxy ships.
- File tools share `WorkspacePolicy` with Shell (`.git` / `.orbit` blocked). Host git clone/finalize always runs with `core.hooksPath=/dev/null`.
- Ordinary Docker is not a perfect hostile multi-tenant boundary; treat as single-tenant self-host
- Mounting `docker.sock` into the runner **daemon** is host-equivalent trust for the operator
- Concurrent continuation tasks on the same parent workspace are rejected (workspace mutex)

## Models / providers

- **Source of truth:** Orbit Editor Chat model selector (`providerName` + `modelName`)
- **Setup:** pairing / connect auto-syncs **all copyable BYOK providers**; optional **Sync all providers now** for forced refresh
- Task payloads send **only** `providerId` + `modelId` (no API keys)
- **Orbit Provider / OAuth** (`orbit`, `clinePass`, ChatGPT Plus, SuperGrok) and native **Anthropic**: **unavailable** on remote v1 — switch Chat to a BYOK / OpenAI-Compatible model
- Custom OpenAI-Compatible HTTPS endpoints: default origin policy is `trusted` on loopback binds and `allowlist` on non-loopback binds. Set `ORBIT_RUNNER_PROVIDER_ORIGIN_POLICY` explicitly to override. Cloud metadata / link-local (IPv4 + IPv6) hosts are always blocked.
- Local models (Ollama / LM Studio): endpoint is the **runner** machine’s localhost

## Transport

- **Direct WebSocket only**; relay/control service is designed via `Transport` interface but not implemented

## Auth / product

- Direct/LAN pairing does not use Orbit login (by design)
- Single dashboard operator password (no multi-user RBAC)
- No built-in TLS — use reverse proxy or localhost

## Continuity

- Tasks continue if the editor disconnects; reconnect restores state/events and pending approvals. Approval prompts timeout-deny after ten minutes.
- Direct mode currently uses one reconnecting subscription socket per active task rather than a multiplexed runner socket.
- Patch handoff is capped at 1 MiB; larger patches remain visible as truncated and cannot be Apply'd. Prefer **Open PR** / **Checkout locally** when the branch was pushed.
- Branch push requires the repo on `ORBIT_RUNNER_CREDENTIALED_REPOSITORIES` plus host git credentials. Without that, handoff degrades to Apply locally only.
- Failed / cancelled tasks do not push partial branches.
