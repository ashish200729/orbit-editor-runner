# Orbit Runner — Release readiness (v0.1)

Date: 2026-07-22

## Verdict

**Hardened direct self-hosted workflow, pending Docker E2E and release-infrastructure signoff.**

## Locked product decisions

| Decision | Choice |
|----------|--------|
| Agent loop | Runner owns full loop (model + tools) |
| UI selector | Local \| Self-hosted Runner |
| Editor online | Not required after submit; reconnect + replay |
| Git v1 | GitHub/GitLab **HTTPS** only |
| Auth | Pairing code; Orbit login not required for direct mode |
| Keys | BYO keys encrypted on runner; editor sends model selection only |

## Validation snapshot

| Check | Status |
|-------|--------|
| `orbit-runner` unit tests | 74+ pass (incl. workspace policy, git hook suppression, git_push skip, integration smoke) |
| `orbit-runner` typecheck / build | pass |
| Editor runner unit tests | protocol, state machine, capabilities, git, welcome validation |
| Full E2E Docker install | Manual checklist below |

## Manual E2E checklist (ship gate)

1. Fresh `docker compose up` → complete dashboard setup via UI with setup token
2. Pair runner → capabilities negotiate → submit task → approve shell → handoff PR
3. Kill runner mid-task → editor shows LOST after reconnect exhaustion
4. SSH remote repo → blocked with clear error
5. Continuation turn uses branch HEAD; second concurrent continuation rejected
6. Forget runner locally when offline
7. Private repo without credentials → clear allowlist error
8. Negotiate / task with `git_push: false` → completes without push

## Must-fix / harden before stable public release

1. Fine-grained network allowlists (not only Docker `none`/`bridge`) — `dns-https` still equals bridge
2. Git credential injection (short-lived tokens) end-to-end tested
3. Optional self-hosted relay control plane (transport stub exists)
4. Image signing / SBOM / vulnerability scan in release pipeline
5. Dashboard TLS guidance verified with a reverse-proxy reference deployment
6. Formal security review and real Docker/Compose task E2E in CI
7. Multiplex multiple remote tasks over one WebSocket

## Operator trust notes

- Mounting `docker.sock` into the **daemon** is host-equivalent for the operator.
- Task containers never receive `docker.sock`.
- Do not enable `ORBIT_RUNNER_ALLOW_LOCAL_ISOLATOR` in production.
