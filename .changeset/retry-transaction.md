---
"@pimacore/core": minor
"@pimacore/parties": patch
---

`retryTransaction` runs a whole host transaction again when PimaCore reports a retryable error, with a short pause between attempts.

Adding an address or a contact to a party no longer needs the optional fields spelled out: `line2`, `region`, `postalCode` and `label` may be left out.
