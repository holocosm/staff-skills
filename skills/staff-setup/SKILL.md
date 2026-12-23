---
name: staff-setup
description: Verify required host tools and idempotently initialize ~/.moshi/chief/chief-staff.json for Chief of Staff skills.
---

Run the bundled setup script to check readiness and initialize the optional configuration file without overwriting existing user exclusions:

```zsh
mise x bun -- bun --no-env-file scripts/setup.ts --dry-run
```

Omit `--dry-run` to create `~/.moshi/chief/chief-staff.json` with safe defaults if it does not exist (override path with `--config <path>`).

### What it checks and creates

- **Required tools:** `mise`, `bun`, `moshi-hook`, `herdr`, `git` (`ready: true` only when all are present).
- **Optional tools:** `gh`, `tmux`.
- **Config file (`~/.moshi/chief/chief-staff.json`):** Created only if missing (`status: "created"` / `"would_create"`). When already present (`status: "exists"`), it is left completely untouched.
