import {
  type CommandContext,
  defineCommand,
  defineQuery,
  ErpError,
  invalidInput,
  knownErrorCodes,
  Money,
  newId,
  type PublicOperations,
  SERIES_PATTERN,
  s,
} from '@pimacore/core'
import { toBigIntValue, toBoolValue, toNullableString } from '@pimacore/storage'
import {
  ACCOUNT_TYPES,
  assertBalanced,
  balanceKey,
  balanceSheet,
  breachesNormalSide,
  buildLinesFromRules,
  deltasByAccount,
  formatJournalNumber,
  journalRequestHash,
  profitAndLoss,
  type ReportAccount,
  splitBalanceKey,
  type TrialBalanceAccount,
  trialBalanceRows,
} from './domain'
import {
  type AccountRow,
  accountNotFound,
  type JournalRow,
  LedgerStore,
  rowToAccount,
  rowToJournal,
  rowToLine,
  rowToPeriod,
} from './store'
import type {
  Account,
  AccountActivity,
  AccountActivityLine,
  AccountBalance,
  AccountType,
  BalanceSheet,
  Journal,
  JournalLine,
  JournalLineInput,
  JournalSource,
  LedgerIssue,
  LedgerPeriod,
  LedgerVerifyResult,
  PostingRule,
  PostResult,
  ProfitAndLoss,
  TrialBalanceRow,
} from './types'

/** The ledger's commands and queries. Service methods and the internal API run these. */

const lineInput = s.object({
  accountId: s.id(),
  amount: s.money({ nonZero: true }).describe('Signed: a debit is positive, a credit negative.'),
  memo: s.string({ max: 500 }).optional(),
})

const ruleInput = s.object({
  id: s.id(),
  version: s.integer({ min: 1 }),
  lines: s.array(
    s.object({
      accountId: s.id(),
      direction: s.enum(['debit', 'credit']),
      amount: s.money({ nonZero: true }).describe('A magnitude; direction decides the sign.'),
    }),
    { min: 2 },
  ),
})

const idempotencyKey = s
  .string({ min: 1, max: 191 })
  .describe('Reusing a key with the same payload replays the original result.')

export const createAccount = defineCommand({
  name: 'ledger.account.create',
  permission: 'ledger.account.write',
  description: 'Create an account in the chart of accounts.',
  input: s.object({
    code: s.string({ min: 1, max: 64 }),
    name: s.string({ min: 1, max: 255 }),
    type: s.enum(ACCOUNT_TYPES),
    normalBalance: s.enum(['debit', 'credit']),
    currency: s.currency().nullable().optional(),
    parentId: s.id().nullable().optional(),
    balanceMode: s.enum(['derived', 'locked']).optional(),
  }),
  async handler(cx, input): Promise<Account> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    const currency = input.currency ?? null
    if (currency !== null) await store.assertCurrencyKnown(currency)

    let parent: AccountRow | null = null
    if (input.parentId !== undefined && input.parentId !== null) {
      parent = await store.account(input.parentId)
      if (parent.type !== input.type) {
        throw invalidInput(
          `Account ${input.code} is ${input.type} but its parent ${parent.code} is ${parent.type}.`,
          { parentId: input.parentId },
        )
      }
      const parentCurrency = toNullableString(parent.currency)
      if (currency !== null && parentCurrency !== null && currency !== parentCurrency) {
        throw invalidInput(
          `Account ${input.code} is ${currency} but its parent ${parent.code} is ${parentCurrency}.`,
          { parentId: input.parentId },
        )
      }
    }

    const now = cx.runtime.clock.now()
    const row: AccountRow = {
      tenant_id: store.tenantId,
      id: newId(now.getTime()),
      code: input.code,
      name: input.name,
      type: input.type,
      normal_balance: input.normalBalance,
      currency: currency ?? (parent === null ? null : toNullableString(parent.currency)),
      parent_id: parent?.id ?? null,
      is_postable: true,
      balance_mode: input.balanceMode ?? 'derived',
      created_at: now.toISOString(),
    }
    await store.insertUnique(() => store.table('ledger_account').insert(row), {
      message: `Account code ${row.code} already exists for this tenant.`,
      fix: 'Pick a different code, or use the existing account.',
      details: { code: row.code },
    })
    // A parent with children stops accepting postings; leaves take them.
    if (parent !== null && toBoolValue(parent.is_postable)) {
      await store.markNotPostable(parent.id)
      cx.audit({
        action: 'ledger.account.updated',
        entityType: 'ledger_account',
        entityId: parent.id,
        changes: { is_postable: { from: true, to: false } },
      })
    }
    cx.audit({
      action: 'ledger.account.created',
      entityType: 'ledger_account',
      entityId: row.id,
      changes: {
        code: { from: null, to: row.code },
        name: { from: null, to: row.name },
        type: { from: null, to: row.type },
        normal_balance: { from: null, to: row.normal_balance },
        currency: { from: null, to: row.currency },
        parent_id: { from: null, to: row.parent_id },
        balance_mode: { from: null, to: row.balance_mode },
      },
    })
    return rowToAccount(row)
  },
})

export const createPeriod = defineCommand({
  name: 'ledger.period.create',
  permission: 'ledger.period.write',
  description: 'Open an accounting period. Periods may not overlap.',
  input: s.object({ startsOn: s.date(), endsOn: s.date() }),
  async handler(cx, input): Promise<LedgerPeriod> {
    if (input.endsOn < input.startsOn) {
      throw invalidInput(`Period ends ${input.endsOn} before it starts ${input.startsOn}.`, {
        startsOn: input.startsOn,
        endsOn: input.endsOn,
      })
    }
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    const clash = await store.overlappingPeriod(input.startsOn, input.endsOn)
    if (clash !== undefined) {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Period ${input.startsOn} to ${input.endsOn} overlaps period ${clash.starts_on} to ${clash.ends_on}.`,
        fix: 'Choose a range that does not overlap an existing period.',
        details: { startsOn: input.startsOn, endsOn: input.endsOn },
      })
    }
    const row = {
      tenant_id: store.tenantId,
      id: newId(cx.runtime.clock.now().getTime()),
      starts_on: input.startsOn,
      ends_on: input.endsOn,
      status: 'open',
      closed_at: null,
      closed_by: null,
    }
    await store.insertUnique(() => store.table('ledger_period').insert(row), {
      message: `Period ${input.startsOn} to ${input.endsOn} already exists.`,
      fix: 'Use the existing period.',
      details: { startsOn: input.startsOn, endsOn: input.endsOn },
    })
    cx.audit({
      action: 'ledger.period.created',
      entityType: 'ledger_period',
      entityId: row.id,
      changes: {
        starts_on: { from: null, to: row.starts_on },
        ends_on: { from: null, to: row.ends_on },
        status: { from: null, to: 'open' },
      },
    })
    return rowToPeriod(row)
  },
})

export const closePeriod = defineCommand({
  name: 'ledger.period.close',
  permission: 'ledger.period.close',
  description:
    'Close a period: nothing more can post into it, and its closing balances are snapshotted.',
  input: s.object({ periodId: s.id() }),
  async handler(cx, input): Promise<LedgerPeriod> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    const period = await store.period(input.periodId, { lock: true })
    if (period.status === 'closed') {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Period ${period.starts_on} to ${period.ends_on} is already closed.`,
        fix: 'Reopen it first with the ledger.period.reopen permission if you must change it.',
        details: { periodId: period.id },
      })
    }
    // Closed periods always form a prefix of the calendar. The snapshot
    // written below is only valid if nothing can later be posted on or
    // before its date, so an earlier period must not still be open.
    const earlierOpen = await store.earliestOpenBefore(period.starts_on)
    if (earlierOpen !== undefined) {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Period ${period.starts_on} to ${period.ends_on} cannot close while the earlier period ${earlierOpen.starts_on} to ${earlierOpen.ends_on} is open.`,
        fix: 'Close periods in calendar order: close the earlier period first.',
        details: { periodId: period.id, openPeriodId: earlierOpen.id },
      })
    }
    const closedAt = cx.runtime.clock.now().toISOString()
    await store.setPeriodStatus(period, {
      status: 'closed',
      closed_at: closedAt,
      closed_by: cx.ctx.actor.id,
    })
    await store.writeSnapshots(period.ends_on)
    cx.audit({
      action: 'ledger.period.closed',
      entityType: 'ledger_period',
      entityId: period.id,
      changes: {
        status: { from: 'open', to: 'closed' },
        closed_at: { from: null, to: closedAt },
        closed_by: { from: null, to: cx.ctx.actor.id },
      },
    })
    cx.emit({
      type: 'ledger.period.closed',
      payload: { periodId: period.id, startsOn: period.starts_on, endsOn: period.ends_on },
      aggregateType: 'ledger_period',
      aggregateId: period.id,
    })
    return rowToPeriod({
      ...period,
      status: 'closed',
      closed_at: closedAt,
      closed_by: cx.ctx.actor.id,
    })
  },
})

export const reopenPeriod = defineCommand({
  name: 'ledger.period.reopen',
  permission: 'ledger.period.reopen',
  description: 'Reopen the most recently closed period so corrections can post into it.',
  input: s.object({ periodId: s.id() }),
  async handler(cx, input): Promise<LedgerPeriod> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    const period = await store.period(input.periodId, { lock: true })
    if (period.status === 'open') {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Period ${period.starts_on} to ${period.ends_on} is already open.`,
        fix: 'Close it with the ledger.period.close permission when the period is finished.',
        details: { periodId: period.id },
      })
    }
    // Keep closed periods a prefix of the calendar (see close).
    const laterClosed = await store.latestClosedAfter(period.ends_on)
    if (laterClosed !== undefined) {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Period ${period.starts_on} to ${period.ends_on} cannot reopen while the later period ${laterClosed.starts_on} to ${laterClosed.ends_on} is closed.`,
        fix: 'Reopen periods newest first: reopen the later period before this one.',
        details: { periodId: period.id, closedPeriodId: laterClosed.id },
      })
    }
    await store.setPeriodStatus(period, { status: 'open', closed_at: null, closed_by: null })
    // Snapshots at or after the reopened period may now be stale; balances
    // fall back to lines until the period closes again.
    await store.deleteSnapshotsFrom(period.starts_on)
    cx.audit({
      action: 'ledger.period.reopened',
      entityType: 'ledger_period',
      entityId: period.id,
      changes: {
        status: { from: 'closed', to: 'open' },
        closed_at: { from: period.closed_at, to: null },
        closed_by: { from: period.closed_by, to: null },
      },
    })
    cx.emit({
      type: 'ledger.period.reopened',
      payload: { periodId: period.id, startsOn: period.starts_on, endsOn: period.ends_on },
      aggregateType: 'ledger_period',
      aggregateId: period.id,
    })
    return rowToPeriod({ ...period, status: 'open', closed_at: null, closed_by: null })
  },
})

interface JournalWrite {
  readonly occurredOn: string
  readonly currency: string
  readonly lines: readonly JournalLineInput[]
  readonly series: string
  readonly memo: string | null
  readonly rate: string | null
  readonly source: JournalSource | null
  readonly rule: PostingRule | undefined
  readonly reversalOf: string | null
  readonly idempotencyKey: string
  readonly hash: string
}

/**
 * Post-and-seal: header `pending`, then lines, then the seal flips the
 * status to `posted` only if the complete journal as written sums to zero.
 * A failure before the seal leaves at most a `pending` header, which the
 * command's savepoint rolls back.
 */
async function writeJournal(
  cx: CommandContext,
  store: LedgerStore,
  input: JournalWrite,
): Promise<PostResult> {
  const prior = await store.priorIdempotent(input.idempotencyKey, input.hash)
  if (prior !== null) {
    cx.unchanged('idempotent replay')
    const [journal] = await store.toJournals([prior])
    return { journal: journal ?? rowToJournal(prior, null), replayed: true }
  }

  const period = await store.openPeriodFor(input.occurredOn)

  const accountIds = [...new Set(input.lines.map((line) => line.accountId))]
  const accounts = await store.accounts(accountIds)
  for (const accountId of accountIds) {
    const account = accounts.get(accountId)
    if (account === undefined) throw accountNotFound(accountId)
    if (!toBoolValue(account.is_postable)) {
      throw new ErpError({
        code: knownErrorCodes.ACCOUNT_NOT_POSTABLE,
        message: `Account ${account.code} is not postable.`,
        fix: 'Post to a postable leaf account, never to a parent with children.',
        details: { accountId, code: account.code },
      })
    }
    const accountCurrency = toNullableString(account.currency)
    if (accountCurrency !== null && accountCurrency !== input.currency) {
      throw invalidInput(
        `Account ${account.code} is denominated in ${accountCurrency}, not ${input.currency}.`,
        { accountId, expected: accountCurrency, received: input.currency },
      )
    }
  }

  // Locked accounts take their row lock (in id order) and are checked in
  // this transaction: the resulting balance must stay on the normal side.
  const locked = accountIds.filter((id) => accounts.get(id)?.balance_mode === 'locked')
  await store.lockAccounts(locked)
  const deltas = deltasByAccount(input.lines)
  for (const accountId of locked.sort()) {
    const account = accounts.get(accountId)
    if (account === undefined) continue
    const lines = await store.fetchLines({ accountId, currency: input.currency })
    const current = lines.reduce((total, line) => total + line.amountMinor, 0n)
    const resulting = current + (deltas.get(accountId) ?? 0n)
    if (breachesNormalSide(account.normal_balance as 'debit' | 'credit', resulting)) {
      throw new ErpError({
        code: knownErrorCodes.NEGATIVE_BALANCE,
        message: `Posting would breach account ${account.code}: resulting balance ${resulting} minor units of ${input.currency}.`,
        fix: 'Reduce the amount, or post as an actor allowed to overdraw this account.',
        details: { accountId, currency: input.currency, resulting: resulting.toString() },
      })
    }
  }

  const number = formatJournalNumber(
    await cx.runtime.sequences.next(cx.ctx, `ledger.journal:${input.series}`),
  )
  const now = cx.runtime.clock.now()
  const journalId = newId(now.getTime())
  const journalRow: JournalRow = {
    tenant_id: store.tenantId,
    id: journalId,
    number,
    series: input.series,
    currency: input.currency,
    occurred_on: input.occurredOn,
    period_id: period.id,
    status: 'pending',
    reversal_of: input.reversalOf,
    rate: input.rate,
    source_type: input.source?.type ?? null,
    source_id: input.source?.id ?? null,
    rule_id: input.rule?.id ?? null,
    rule_version: input.rule === undefined ? null : BigInt(input.rule.version),
    posted_at: now.toISOString(),
    posted_by: cx.ctx.actor.id,
    memo: input.memo,
  }
  await store.table('ledger_journal').insert(journalRow)

  const linesTable = store.table('ledger_line')
  for (const line of input.lines) {
    await linesTable.insert({
      id: newId(now.getTime()),
      journal_id: journalId,
      account_id: line.accountId,
      amount_minor: line.amount.amount,
      currency: line.amount.currency,
      memo: line.memo ?? null,
    })
  }

  // The seal: re-sum the complete journal as written, then flip pending→posted.
  const written = await store.journalLines(journalId)
  const sealTotal = written.reduce((total, row) => total + toBigIntValue(row.amount_minor), 0n)
  if (sealTotal !== 0n || written.length !== input.lines.length) {
    throw new ErpError({
      code: knownErrorCodes.JOURNAL_UNBALANCED,
      message: `Journal ${number} does not seal: lines sum to ${sealTotal} minor units.`,
      fix: 'Adjust the lines until debits equal credits. The journal stays pending and unposted.',
      details: { journalId, imbalance: sealTotal.toString() },
    })
  }
  await store.transitionJournal(journalId, 'pending', 'posted', number)
  await store.recordIdempotency(input.idempotencyKey, input.hash, journalId, now.toISOString())

  cx.audit({
    action: 'ledger.journal.posted',
    entityType: 'ledger_journal',
    entityId: journalId,
    changes: {
      status: { from: 'pending', to: 'posted' },
      number: { from: null, to: number },
      series: { from: null, to: input.series },
      currency: { from: null, to: input.currency },
      occurred_on: { from: null, to: input.occurredOn },
      period_id: { from: null, to: period.id },
    },
  })
  cx.emit({
    type: 'ledger.journal.posted',
    payload: {
      journalId,
      number,
      series: input.series,
      currency: input.currency,
      occurredOn: input.occurredOn,
      periodId: period.id,
      reversalOf: input.reversalOf,
      source: input.source,
    },
    aggregateType: 'ledger_journal',
    aggregateId: journalId,
  })

  return { journal: rowToJournal({ ...journalRow, status: 'posted' }, null), replayed: false }
}

export const postJournal = defineCommand({
  name: 'ledger.journal.post',
  permission: 'ledger.post',
  description:
    'Post a balanced journal into the open period covering its date, from lines or a versioned posting rule.',
  input: s.object({
    occurredOn: s.date(),
    currency: s.currency(),
    lines: s.array(lineInput, { min: 2 }).optional(),
    rule: ruleInput.optional(),
    source: s.object({ type: s.string({ min: 1, max: 64 }), id: s.id() }).optional(),
    idempotencyKey,
    series: s.string({ min: 1, max: 32, pattern: SERIES_PATTERN }).optional(),
    memo: s.string({ max: 500 }).optional(),
    rate: s.decimal({ positive: true }).optional(),
  }),
  async handler(cx, input): Promise<PostResult> {
    if (input.rule !== undefined && input.lines !== undefined) {
      throw invalidInput('post takes either lines or a posting rule, not both.')
    }
    const lines = input.rule !== undefined ? buildLinesFromRules(input.rule) : input.lines
    if (lines === undefined) throw invalidInput('post needs either lines or a posting rule.')
    assertBalanced(lines)
    const lineCurrency = lines[0]?.amount.currency
    if (lineCurrency !== input.currency) {
      throw invalidInput(
        `Journal currency is ${input.currency} but its lines are ${lineCurrency ?? 'none'}.`,
        { currency: input.currency, lineCurrency: lineCurrency ?? null },
      )
    }
    const series = input.series ?? 'GL'
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    await store.assertCurrencyKnown(input.currency)
    const write = {
      occurredOn: input.occurredOn,
      currency: input.currency,
      series,
      memo: input.memo ?? null,
      rate: input.rate ?? null,
      source: input.source ?? null,
      rule: input.rule,
      reversalOf: null,
      lines,
    }
    return writeJournal(cx, store, {
      ...write,
      idempotencyKey: input.idempotencyKey,
      hash: journalRequestHash(write),
    })
  },
})

export const reverseJournal = defineCommand({
  name: 'ledger.journal.reverse',
  permission: 'ledger.reverse',
  description:
    'Reverse a posted journal with an equal and opposite journal. A journal can be reversed once.',
  input: s.object({ journalId: s.id(), idempotencyKey, occurredOn: s.date().optional() }),
  async handler(cx, input): Promise<PostResult> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    const original = await store.journal(input.journalId)
    const occurredOn = input.occurredOn ?? original.occurred_on
    const memo = `Reversal of ${original.number}`
    const source =
      original.source_type === null || original.source_id === null
        ? null
        : { type: original.source_type, id: original.source_id }
    const negated: JournalLineInput[] = (await store.journalLines(original.id)).map((row) => {
      const line = rowToLine(row)
      return {
        accountId: line.accountId,
        amount: line.amount.negate(),
        ...(line.memo === null ? {} : { memo: line.memo }),
      }
    })
    const write = {
      occurredOn,
      currency: original.currency,
      series: original.series,
      memo,
      rate: null,
      source,
      rule: undefined,
      reversalOf: original.id,
      lines: negated,
    }
    const hash = journalRequestHash(write)

    // A replay wins over the already-reversed check below.
    const prior = await store.priorIdempotent(input.idempotencyKey, hash)
    if (prior !== null) {
      cx.unchanged('idempotent replay')
      const [journal] = await store.toJournals([prior])
      return { journal: journal ?? rowToJournal(prior, null), replayed: true }
    }
    if (original.status === 'reversed') {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Journal ${original.number} has already been reversed.`,
        fix: 'Find the reversal journal; a posted journal can be reversed only once.',
        details: { journalId: original.id },
      })
    }
    if (original.status !== 'posted') {
      throw new ErpError({
        code: knownErrorCodes.CONFLICT,
        message: `Journal ${original.number} is ${original.status} and cannot be reversed.`,
        fix: 'Only a posted journal can be reversed.',
        details: { journalId: original.id, status: original.status },
      })
    }

    const result = await writeJournal(cx, store, {
      ...write,
      idempotencyKey: input.idempotencyKey,
      hash,
    })
    await store.transitionJournal(original.id, 'posted', 'reversed', original.number)
    cx.audit({
      action: 'ledger.journal.reversed',
      entityType: 'ledger_journal',
      entityId: original.id,
      changes: {
        status: { from: 'posted', to: 'reversed' },
        reversal_journal_id: { from: null, to: result.journal.id },
      },
    })
    cx.emit({
      type: 'ledger.journal.reversed',
      payload: {
        journalId: original.id,
        reversalJournalId: result.journal.id,
        number: original.number,
        reversalNumber: result.journal.number,
      },
      aggregateType: 'ledger_journal',
      aggregateId: original.id,
    })
    return result
  },
})

export const rebuildSnapshots = defineCommand({
  name: 'ledger.snapshots.rebuild',
  permission: 'ledger.period.write',
  description: "Recompute every closed period's balance snapshots from journal lines.",
  input: s.object({}),
  async handler(cx): Promise<{ periodsRebuilt: number }> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    const closed = await store.closedPeriods()
    for (const period of closed) await store.writeSnapshots(period.ends_on)
    cx.audit({
      action: 'ledger.snapshots.rebuilt',
      entityType: 'ledger_period',
      entityId: 'snapshots',
      changes: { periods_rebuilt: { from: null, to: closed.length } },
    })
    return { periodsRebuilt: closed.length }
  },
})

export const getAccount = defineQuery({
  name: 'ledger.account.get',
  permission: 'ledger.read',
  description: 'Read one account.',
  input: s.object({ accountId: s.id() }),
  async handler(cx, input): Promise<Account> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    return rowToAccount(await store.account(input.accountId))
  },
})

export const listAccounts = defineQuery({
  name: 'ledger.account.list',
  permission: 'ledger.read',
  description: 'List the chart of accounts, ordered by code.',
  input: s.object({}),
  async handler(cx): Promise<Account[]> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    return (await store.allAccounts()).map(rowToAccount)
  },
})

export const listPeriods = defineQuery({
  name: 'ledger.period.list',
  permission: 'ledger.read',
  description: 'List accounting periods, oldest first.',
  input: s.object({}),
  async handler(cx): Promise<LedgerPeriod[]> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    return (await store.periods()).map(rowToPeriod)
  },
})

export const getJournal = defineQuery({
  name: 'ledger.journal.get',
  permission: 'ledger.read',
  description: 'Read a journal header.',
  input: s.object({ journalId: s.id() }),
  async handler(cx, input): Promise<Journal> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    const [journal] = await store.toJournals([await store.journal(input.journalId)])
    if (journal === undefined) throw new Error('unreachable: a journal read returned no journal')
    return journal
  },
})

export const listJournals = defineQuery({
  name: 'ledger.journal.list',
  permission: 'ledger.read',
  description:
    'Journal headers, newest first: all of them, or those touching an account, in a date range, a series, from a source or with a status. At most 500 a page.',
  input: s.object({
    accountId: s.id().optional(),
    from: s.date().optional(),
    to: s.date().optional(),
    series: s.string({ min: 1, max: 32 }).optional(),
    sourceType: s.string({ min: 1, max: 64 }).optional(),
    sourceId: s.string({ min: 1, max: 64 }).optional(),
    status: s.enum(['pending', 'posted', 'reversed']).optional(),
    limit: s.integer({ min: 1, max: 500 }).optional(),
    offset: s.integer({ min: 0 }).optional(),
  }),
  async handler(cx, input): Promise<Journal[]> {
    if (input.from !== undefined && input.to !== undefined && input.from > input.to) {
      throw invalidInput(`from (${input.from}) is after to (${input.to}).`, {
        from: input.from,
        to: input.to,
      })
    }
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    if (input.accountId !== undefined) await store.account(input.accountId)
    const rows = await store.journals({
      ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
      ...(input.from === undefined ? {} : { from: input.from }),
      ...(input.to === undefined ? {} : { to: input.to }),
      ...(input.series === undefined ? {} : { series: input.series }),
      ...(input.sourceType === undefined ? {} : { sourceType: input.sourceType }),
      ...(input.sourceId === undefined ? {} : { sourceId: input.sourceId }),
      ...(input.status === undefined ? {} : { status: input.status }),
      limit: input.limit ?? 100,
      offset: input.offset ?? 0,
    })
    return store.toJournals(rows)
  },
})

export const getJournalLines = defineQuery({
  name: 'ledger.journal.lines',
  permission: 'ledger.read',
  description: "Read a journal's lines.",
  input: s.object({ journalId: s.id() }),
  async handler(cx, input): Promise<JournalLine[]> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    await store.journal(input.journalId)
    return (await store.journalLines(input.journalId)).map(rowToLine)
  },
})

export const balanceAsOf = defineQuery({
  name: 'ledger.balance.get',
  permission: 'ledger.read',
  description:
    "An account's signed balance in minor units at the end of a date. Multi-currency accounts need the currency.",
  input: s.object({ accountId: s.id(), asOf: s.date(), currency: s.currency().optional() }),
  async handler(cx, input): Promise<AccountBalance> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    const account = await store.account(input.accountId)
    const currency = input.currency ?? toNullableString(account.currency)
    if (currency === null) {
      throw invalidInput(
        `Account ${account.code} accepts more than one currency; pass the currency to read its balance.`,
        { accountId: input.accountId },
      )
    }
    const total = await accountBalanceAt(store, input.accountId, currency, input.asOf)
    return { accountId: input.accountId, currency, amount: total.toString() }
  },
})

/** The signed balance of one account in one currency at the end of a date. */
async function accountBalanceAt(
  store: LedgerStore,
  accountId: string,
  currency: string,
  asOf: string,
): Promise<bigint> {
  const snapshot = await store.latestSnapshot(accountId, currency, asOf)
  let total = snapshot === undefined ? 0n : toBigIntValue(snapshot.balance_minor)
  const lines = await store.fetchLines({
    asOf,
    accountId,
    currency,
    ...(snapshot === undefined ? {} : { after: snapshot.as_of }),
  })
  for (const line of lines) total += line.amountMinor
  return total
}

function dayBefore(date: string): string {
  const day = new Date(`${date}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() - 1)
  return day.toISOString().slice(0, 10)
}

export const accountActivity = defineQuery({
  name: 'ledger.account.activity',
  permission: 'ledger.read',
  description:
    "An account's lines between two dates with a running balance, from the opening balance to the closing one. Multi-currency accounts need the currency.",
  input: s.object({
    accountId: s.id(),
    from: s.date(),
    to: s.date(),
    currency: s.currency().optional(),
  }),
  async handler(cx, input): Promise<AccountActivity> {
    if (input.from > input.to) {
      throw invalidInput(`from (${input.from}) is after to (${input.to}).`, {
        from: input.from,
        to: input.to,
      })
    }
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    const account = await store.account(input.accountId)
    const currency = input.currency ?? toNullableString(account.currency)
    if (currency === null) {
      throw invalidInput(
        `Account ${account.code} accepts more than one currency; pass the currency to read its activity.`,
        { accountId: input.accountId },
      )
    }
    const opening = await accountBalanceAt(store, input.accountId, currency, dayBefore(input.from))
    let balance = opening
    let debits = 0n
    let credits = 0n
    const lines: AccountActivityLine[] = []
    for (const row of await store.activity(input.accountId, currency, input.from, input.to)) {
      balance += row.amountMinor
      if (row.amountMinor > 0n) debits += row.amountMinor
      else credits -= row.amountMinor
      lines.push({
        journalId: row.journalId,
        series: row.series,
        number: row.number,
        occurredOn: row.occurredOn,
        source:
          row.sourceType === null || row.sourceId === null
            ? null
            : { type: row.sourceType, id: row.sourceId },
        memo: row.memo,
        amount: Money.of(row.amountMinor, currency),
        balance: Money.of(balance, currency),
      })
    }
    return {
      accountId: input.accountId,
      currency,
      from: input.from,
      to: input.to,
      opening: Money.of(opening, currency),
      debits: Money.of(debits, currency),
      credits: Money.of(credits, currency),
      closing: Money.of(balance, currency),
      lines,
    }
  },
})

export const trialBalance = defineQuery({
  name: 'ledger.trial_balance.get',
  permission: 'ledger.read',
  description: 'Every non-zero account balance at the end of a date, split into debit and credit.',
  input: s.object({ asOf: s.date() }),
  async handler(cx, input): Promise<TrialBalanceRow[]> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    const accounts = new Map<string, TrialBalanceAccount>(
      (await store.allAccounts()).map((row) => [
        row.id,
        { id: row.id, code: row.code, name: row.name, type: row.type as AccountType },
      ]),
    )
    return trialBalanceRows(await store.balancesAt(input.asOf), accounts)
  },
})

async function reportAccounts(store: LedgerStore): Promise<Map<string, ReportAccount>> {
  return new Map(
    (await store.allAccounts()).map((row) => [
      row.id,
      {
        id: row.id,
        code: row.code,
        name: row.name,
        type: row.type as AccountType,
        parentId: row.parent_id,
      },
    ]),
  )
}

export const profitAndLossReport = defineQuery({
  name: 'ledger.report.profit_and_loss',
  permission: 'ledger.read',
  description:
    'Profit and loss (income statement) for a date range in one currency: income and expense accounts with their movement, and net income.',
  input: s.object({ from: s.date(), to: s.date(), currency: s.currency() }),
  async handler(cx, input): Promise<ProfitAndLoss> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    return profitAndLoss(
      input,
      await store.movements(input.from, input.to, input.currency),
      await reportAccounts(store),
    )
  },
})

export const balanceSheetReport = defineQuery({
  name: 'ledger.report.balance_sheet',
  permission: 'ledger.read',
  description:
    'Balance sheet at the end of a date in one currency: assets, liabilities and equity, with income less expenses not yet closed shown as current earnings.',
  input: s.object({ asOf: s.date(), currency: s.currency() }),
  async handler(cx, input): Promise<BalanceSheet> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    return balanceSheet(input, await store.balancesAt(input.asOf), await reportAccounts(store))
  },
})

export const verifyLedger = defineQuery({
  name: 'ledger.verify',
  permission: 'ledger.read',
  description:
    'Recompute derived state from source rows: every journal balances and every snapshot matches its lines.',
  input: s.object({}),
  async handler(cx): Promise<LedgerVerifyResult> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    const issues: LedgerIssue[] = []
    const journals = await store.journalTotals()
    for (const journal of journals) {
      if (journal.status === 'pending') {
        issues.push({
          kind: 'journal_pending',
          message: `Journal ${journal.number} is still pending.`,
          details: { journalId: journal.id },
        })
      } else if (journal.total !== 0n || journal.lines < 2) {
        issues.push({
          kind: 'journal_unbalanced',
          message: `Journal ${journal.number} has ${journal.lines} lines summing to ${journal.total}.`,
          details: { journalId: journal.id, imbalance: journal.total.toString() },
        })
      }
    }
    const snapshots = await store.snapshots()
    const byDate = new Map<string, Map<string, bigint>>()
    for (const snapshot of snapshots) {
      if (!byDate.has(snapshot.as_of)) {
        byDate.set(snapshot.as_of, await store.balancesFromLines(snapshot.as_of))
      }
    }
    for (const [asOf, expected] of byDate) {
      const stored = new Map(
        snapshots
          .filter((row) => row.as_of === asOf)
          .map((row) => [
            balanceKey(row.account_id, row.currency),
            toBigIntValue(row.balance_minor),
          ]),
      )
      for (const key of new Set([...expected.keys(), ...stored.keys()])) {
        const actual = stored.get(key) ?? 0n
        const recomputed = expected.get(key) ?? 0n
        if (actual === recomputed) continue
        const { accountId, currency } = splitBalanceKey(key)
        issues.push({
          kind: 'snapshot_mismatch',
          message: `Snapshot for account ${accountId} at ${asOf} is ${actual}, lines give ${recomputed}.`,
          details: {
            accountId,
            currency,
            asOf,
            snapshot: actual.toString(),
            lines: recomputed.toString(),
          },
        })
      }
    }
    return {
      valid: issues.length === 0,
      journalsChecked: journals.length,
      snapshotsChecked: snapshots.length,
      issues,
    }
  },
})

export const lockPeriodFor = defineQuery({
  name: 'ledger.period.lock_for',
  permission: 'ledger.post',
  internal: true,
  description:
    'Share-lock the open period covering a date, so a module that posts later in its command takes the period lock first, as the lock order requires.',
  input: s.object({ occurredOn: s.date() }),
  async handler(cx, input): Promise<LedgerPeriod> {
    const store = await LedgerStore.open(cx.runtime, cx.ctx)
    return rowToPeriod(await store.openPeriodFor(input.occurredOn))
  },
})

export const ledgerCommands = [
  createAccount,
  createPeriod,
  closePeriod,
  reopenPeriod,
  postJournal,
  reverseJournal,
  rebuildSnapshots,
] as const

export const ledgerQueries = [
  getAccount,
  listAccounts,
  listPeriods,
  getJournal,
  getJournalLines,
  listJournals,
  accountActivity,
  balanceAsOf,
  trialBalance,
  profitAndLossReport,
  balanceSheetReport,
  verifyLedger,
  lockPeriodFor,
] as const

/** The ledger module's public operations by name, with their input and result types, for typed clients. */
export type LedgerOperations = PublicOperations<
  (typeof ledgerCommands)[number] | (typeof ledgerQueries)[number]
>
