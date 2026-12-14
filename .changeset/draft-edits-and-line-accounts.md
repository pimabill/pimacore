---
"@pimacore/documents": minor
"@pimacore/ledger": minor
"@pimacore/storage": minor
---

Drafts can be edited: `documents.updateDraft` (`documents.document.update`) changes a draft's party, dates, lines or metadata and recomputes its totals. A document returned to draft by a rejection can be corrected and submitted again.

A document line can name its own `accountId`. Its amount posts there instead of the posting rule's revenue account (invoices, credit notes) or expense account (bills). Run `erp.migrate()` after upgrading: it adds the column for this.

`addColumnMigration` adds a column to a released table as a new migration step.
