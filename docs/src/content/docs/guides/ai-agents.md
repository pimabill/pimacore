---
title: Working with AI agents
description: How to give coding assistants and AI agents what they need to use pimacore correctly, and the guardrails that catch them when they don't.
---

A lot of production code is now written with an AI assistant in the loop. pimacore is designed to be used correctly by an agent, and to fail safely when it isn't.

## Give your assistant the docs

| Resource | What it is |
|---|---|
| [`/llms.txt`](../../llms.txt) | A short index of the docs with links |
| [`/llms-full.txt`](../../llms-full.txt) | Every guide and concept page in one Markdown file |
| `<any page>.md` | Each page as Markdown, e.g. [`/concepts/transactions.md`](../../concepts/transactions.md) |
| TypeScript types | Every package ships complete `.d.ts` types with doc comments |

Point your assistant at `llms-full.txt` when it starts working with pimacore, or paste the relevant page's `.md` URL into the conversation.

## Rules for your project

Add this to the instructions file your assistant reads (`AGENTS.md`, `CLAUDE.md`, `.cursor/rules`, `.github/copilot-instructions.md`, or similar):

```md
## pimacore

- pimacore is an embedded library: it writes to our database inside our transactions.
- Inside a transaction, always call pimacore through `erp.withTx(executor)` with the same client
  that the transaction uses. Never call the default `erp` handle for writes that must commit together.
- Money is `Money` (bigint minor units). Never use JavaScript numbers or floats for amounts.
  Use `Money.fromDecimal('12.50', 'USD')` for input and `money.toDecimalString()` for display.
- Quantities are decimal strings ('1', '2.5'), never numbers.
- Every write that can race takes an `idempotencyKey`. Derive it from our own ids
  (e.g. `order-${order.id}`) and reuse the same key on retry.
- Errors are `ErpError` with `code`, `fix` and `retryable`. Read `fix` before changing code.
  Retry the whole transaction only when `retryable` is true.
- Do not write to pimacore tables with SQL. Read them freely; write through the API.
- Every call needs a `ctx` with actor, tenantId and permissions. Never invent permissions to make
  a call pass; grant them in our role setup.
```

## Errors that explain themselves

Every failure carries a stable code and a fix, so an agent can recover without guessing:

```json
{
  "code": "PERIOD_CLOSED",
  "message": "Period 2026-03-01 to 2026-03-31 is closed; cannot post on 2026-03-14.",
  "fix": "Post into an open period, or reopen the closed period with the ledger.period.reopen permission.",
  "retryable": false
}
```

Input errors name the exact field, for example `details.path: "lines[1].amount"`, so a fix can target the right line.

## Schemas for tools and forms

Operations defined as commands export their input as JSON Schema through `erp.describe().operations`, along with their name, permission and description. That is the shape tool definitions, OpenAPI documents and generated forms need:

```ts
const tools = erp.describe().operations
  .filter((op) => op.kind === 'command')
  .map((op) => ({ name: op.name, description: op.description, input_schema: op.input }))
```

## Guardrails for automated callers

When an agent or automation calls pimacore on behalf of your business, the same controls that protect you from human mistakes apply:

- **Least privilege.** Give the automation its own actor (`type: 'api_key'`) with only the permissions it needs. A missing permission fails with `FORBIDDEN`.
- **Maker-checker.** Approval rules can require one or more approvers, distinct from the maker, for documents above a threshold, so an automated maker cannot approve its own work.
- **A complete record.** Every change records its actor in the hash-verified audit trail. `erp.audit.timeline()` shows exactly what the automation did.
- **Safe retries.** Idempotency keys mean an agent that retries after a timeout replays the original result instead of posting twice.
