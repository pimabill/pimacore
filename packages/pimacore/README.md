# pimacore

The umbrella package. Install this when you want one import path:

```bash
pnpm add pimacore
```

```ts
import { createErp, ledger, parties, documents, Money, newId } from 'pimacore'
```

It re-exports `@pimacore/core` in full and the module factories from every
first-party package. If you want a smaller dependency graph, depend on the
individual `@pimacore/*` packages instead; the umbrella is a convenience, not a
requirement.

Part of [PimaCore](../../README.md). Apache-2.0.
