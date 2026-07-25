# Threat model

## Assets

1. Provider API keys stored on the runner  
2. Device credentials / dashboard password  
3. Source code in task workspaces  
4. Host Docker engine (if socket mounted into daemon)  
5. Integrity of task outcomes / event logs  

## Adversaries

| Adversary | Assumptions |
|-----------|-------------|
| Paired editor (malicious prompt) | Can create tasks, request tools; constrained by container + policies |
| LAN eavesdropper | If WS not TLS-terminated; mitigate with localhost/VPN/TLS reverse proxy |
| Compromised task container | No docker.sock, non-root, limited caps — lateral movement to host Docker should fail |
| Stolen pairing code | Short TTL; single use |
| Stolen device credential | Can drive tasks until revoked |

## Controls

- Encrypted secret store; redaction in logs  
- Pairing TTL + hashed credentials  
- Permission engine: ALLOW / ASK / DENY  
- Docker isolation for tasks; emergency stop  
- Capability negotiation refuses browser/computer_use/etc. in v1  

## Out of scope (v1)

- Multi-tenant hostile co-tenancy on one runner  
- Formal attestation of runner binaries  
- Relay/control-plane hardening (not implemented yet)  
