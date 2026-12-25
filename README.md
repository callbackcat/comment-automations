# Comment automations, backend design

A backend for automations that start when someone comments on a social media post. It replies to the comment, asks for an email by DM, waits for the answer, then sends a link.

**Start with [submission.md](submission.md).** It's about a 10 minute read.

| Folder | What's inside |
|---|---|
| [`simulation/`](simulation) | Runs the design on real Postgres with racing workers, crashes and a fake Instagram |
| [`architecture/diagrams/`](architecture/diagrams) | The charts, and the script that draws them |
