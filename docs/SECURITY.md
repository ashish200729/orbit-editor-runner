# Security

## Secrets

- Provider API keys are **BYO on the runner**, sealed with AES-256-GCM under `ORBIT_RUNNER_MASTER_KEY`.
- Editors send model selection only; keys are never accepted on `task.create`.
- Event logs and streamed payloads pass through secret redaction (API key patterns, bearer tokens, password/secret fields).

## Pairing & credentials

- Pairing codes: 8 characters, 10-minute TTL, single use.
- Successful redeem issues a device credential (stored as HMAC hash).
- Dashboard sessions use httpOnly cookies.
- Dashboard password is scrypt-hashed.

## Isolation

- Task containers: non-privileged, read-only root filesystem, `no-new-privileges`, all capabilities dropped, resource limits, and the non-root workspace UID/GID.
- **Never** mount Docker socket into task containers.
- Shell tools run in the task container. File tools operate on the bind-mounted workspace under the same WorkspacePolicy (`.git` / `.orbit` protected). Host git clone/finalize always disables hooks.

## Network

- Default task-container egress is `none`. `dns-https` is currently coarse Docker bridge networking, not an allowlist.
- Compose publishes dashboard/WS on host loopback. Remote deployments require a TLS reverse proxy and `wss://`.
- Non-loopback first setup requires a bootstrap setup token unless the operator explicitly declares a loopback-only proxy deployment.
- Repository `.orbit/runner.yaml` execution is disabled unless the operator sets `ORBIT_RUNNER_TRUST_REPOSITORY_CONFIG=true`.

## Operator decisions

Mounting `/var/run/docker.sock` into the **runner daemon** is **host-equivalent trust**. Documented in compose and [TRUST_BOUNDARIES.md](TRUST_BOUNDARIES.md).

## Provider endpoints

- Default `ORBIT_RUNNER_PROVIDER_ORIGIN_POLICY=trusted`: credentials provisioned from a paired editor or the dashboard may target any **HTTPS** origin (HTTP only on loopback). This matches single-tenant self-host BYOK.
- Stricter mode: `ORBIT_RUNNER_PROVIDER_ORIGIN_POLICY=allowlist` plus `ORBIT_RUNNER_ALLOWED_PROVIDER_ORIGINS`.
- Always blocked: cloud metadata / link-local hosts (SSRF). Keys are sealed at rest; changing base URL without re-sending the key is rejected.
