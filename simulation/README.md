# Simulation

Runs the design from `../submission.md` on real Postgres, with racing workers and a fake Instagram.

| File | What it does |
|---|---|
| `engine.mjs` | The design: tables, router, sender and sweeper rules |
| `sim.mjs` | People, faults, the fake Instagram, and the rules that must never break |
| `audit.mjs` | The self-check: receipts, balance and the cross-off list |
| `run.mjs` | Runs many scenarios in parallel, each in its own database |
| `volume.mjs` | Times a spike of 12,000 comments |
| `audit-test.mjs` | Breaks healthy data to see whether the self-check notices |
| `rotation-test.mjs` | Checks that one viral post can't block another |

Use a throwaway Postgres 17, because these scripts create and drop databases named `sim_*`:

```bash
initdb -D ./pgdata -U postgres -A trust
pg_ctl -D ./pgdata -o "-p 55439 -c max_connections=600" start
npm install
node run.mjs --seeds=5 --procs=12
node volume.mjs --keep && node audit-test.mjs
```

`submitted` is the first version of the design and `reviewed` is the final one. A seed fixes the people and the faults, but thread timing is real, so a run is not repeatable step by step.
