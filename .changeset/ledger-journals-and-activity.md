---
"@pimacore/ledger": minor
---

`ledger.listJournals` (`ledger.journal.list`) lists journals, newest first, by account, dates, source or status. `ledger.accountActivity` (`ledger.account.activity`) returns an account's opening balance, its lines with a running balance, and its closing balance over a period. Every journal now has `reversedBy`, the id of the journal that reversed it.
