---
"@pimacore/documents": minor
"pimacore": minor
---

Documents can keep a fiscal result. `documents.recordFiscalResult` (permission `documents.fiscal`) stores what an authority answered for a posted document: `pending`, `signed` or `failed`, with the fiscal number, verification code, QR payload, device and error. A failed record can go back to `pending` for a retry; a signed one is final. Every document now returns its records as `fiscal`. A document with a signed record cannot be voided and fails with `DOCUMENT_FISCALISED`; issue a credit note instead. Run `erp.migrate()` after upgrading.
