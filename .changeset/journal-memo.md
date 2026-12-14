---
"@pimacore/ledger": patch
---

A journal now keeps the `memo` it was posted with, and returns it on `Journal`. Earlier it was accepted and dropped. A reversal's memo reads "Reversal of" and the original's number, and account activity shows the journal's memo on lines that have none of their own. Run `erp.migrate()` after upgrading: it adds the column for this. Journals posted before then have no memo.
