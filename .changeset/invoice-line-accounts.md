---
"@pimacore/invoice": minor
---

Draft lines carry an optional `accountId`. `draftToRequest` sends it, and `draftFromDocument` keeps it, so a line that posts to its own account survives editing.
