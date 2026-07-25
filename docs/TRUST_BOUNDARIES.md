# Trust boundaries

```
┌─────────────────────────────────────────────────────────────┐
│ Operator host                                                │
│  ┌──────────────────────┐     docker.sock (optional)         │
│  │ Runner daemon        │◄──────────────────────────────┐    │
│  │ - keys (encrypted)   │                               │    │
│  │ - auth / tasks / WS  │     TRUSTED                    │    │
│  └──────────┬───────────┘                               │    │
│             │ creates                                    │    │
│             ▼                                            │    │
│  ┌──────────────────────┐                               │    │
│  │ Task container       │  NO docker.sock                │    │
│  │ non-root, limited    │  UNTRUSTED relative to host    │    │
│  └──────────────────────┘                               │    │
└─────────────────────────────────────────────────────────────┘
          ▲
          │ WS protocol (paired device)
   Orbit Editor (control UI)
```

## Boundaries

1. **Editor ↔ Runner:** Authenticated device credential after pairing. Editor is not trusted with provider keys.  
2. **Runner daemon ↔ Docker engine:** If `docker.sock` is mounted into the daemon, the daemon is **host-equivalent**. This is an explicit operator choice.  
3. **Daemon ↔ Task container:** Task is untrusted. No privileged mode, no socket mount, policy-gated tools.  
4. **Dashboard:** Password-gated; local operators only by default bind.  

## Never

- Never mount `docker.sock` into task containers.  
- Never send provider API keys from the editor per task.  
- Never treat “Self-hosted Runner” as Orbit-operated cloud.
