---
"@pimacore/inventory": minor
---

Items can be tracked by lot, or by lot with an expiry date. `inventory.setTracking` chooses `none` (the default, unchanged), `lot` or `lot_expiry`, and is refused with `TRACKING_LOCKED` while the item has stock. For tracked items, receipt and count lines take a `lot` (and `expiresOn`), and issue and transfer lines either name `lots` or are picked first-expired-first-out (`fefo`) or first-in-first-out (`fifo`). Expired lots are never picked automatically; naming one needs `allowExpired: true` and is audited. Reversals return stock to its lots, and a posted invoice picks lots too. New queries: `stockByLot` and `expiringWithin`. New error codes: `LOT_REQUIRED`, `EXPIRY_REQUIRED`, `LOT_EXPIRED`, `LOT_UNKNOWN`, `LOT_EXPIRY_MISMATCH`, `TRACKING_LOCKED`. Move lines return `lotId`, stock items return `tracking`, and `verify` can report `lot_mismatch`. Run `erp.migrate()` after upgrading.
