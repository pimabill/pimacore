import { createHash } from 'node:crypto'
import {
  assertIsoDate as assertDate,
  assertPermission,
  type Ctx,
  defineModule,
  ErpError,
  invalidInput,
  knownErrorCodes,
  type ModuleManifest,
  type ModuleRuntime,
  Money,
  newId,
  normaliseCurrencyCode as normaliseCurrency,
  SERIES_PATTERN,
  type SqlExecutor,
} from '@pimacore/core'
import {
  engineForKind,
  exclusiveLock,
  insertToleratingUnique,
  isUniqueViolation,
  type Kysely,
  kyselyFor,
  scopedTable,
  shareLock,
  sql,
  tableMigrations,
  toBigIntValue,
  toBoolValue,
  toNullableBigInt,
  toNullableIso,
  toNullableString,
} from '@pimacore/storage'
import { assertBalanced } from './balances'
import {
  currencySeedMigrations,
  type LedgerCurrencyRowShape,
  ledgerCurrencyTable,
  ledgerTables,
} from './schema'
import {
  type Account,
  type AccountBalance,
  type BalanceMode,
  buildLinesFromRules,
  type CreatePeriodInput,
  type Journal,
  type JournalLineInput,
  type JournalSource,
  type LedgerPeriod,
  type NormalBalance,
  type PeriodStatus,
  type PostingRule,
  type PostJournalInput,
  type TrialBalanceRow,
} from './types'

export interface AccountRow {
  tenant_id: string
  id: string
  code: string
  name: string
  type: string
  normal_balance: string
  currency: string | null
  parent_id: string | null
  is_postable: boolean
  balance_mode: string
  created_at: string
}

export interface PeriodRow {
  tenant_id: string
  id: string
  starts_on: string
  ends_on: string
  status: string
  closed_at: string | null
  closed_by: string | null
}

export interface JournalRow {
  tenant_id: string
  id: string
  number: string
  series: string
  currency: string
  occurred_on: string
  period_id: string
  status: string
  reversal_of: string | null
  rate: string | null
  source_type: string | null
  source_id: string | null
  rule_id: string | null
  rule_version: bigint | null
  posted_at: string
  posted_by: string
}

export interface LineRow {
  tenant_id: string
  id: string
  journal_id: string
  account_id: string
  amount_minor: bigint
  currency: string
  memo: string | null
}

export interface SnapshotRow {
  tenant_id: string
  account_id: string
  currency: string
  as_of: string
  balance_minor: bigint
}

export interface IdempotencyRow {
  tenant_id: string
  key: string
  request_hash: string
  result_journal_id: string
  created_at: string
}

export interface CounterRow {
  tenant_id: string
  series: string
  next_value: bigint
}

export interface LedgerDatabase {
  ledger_account: AccountRow
  ledger_period: PeriodRow
  ledger_journal: JournalRow
  ledger_line: LineRow
  ledger_snapshot: SnapshotRow
  ledger_idempotency: IdempotencyRow
  ledger_counter: CounterRow
  ledger_currency: LedgerCurrencyRowShape
}

export interface CreateAccountInput {
  readonly code: string
  readonly name: string
  readonly type: Account['type']
  readonly normalBalance: Account['normalBalance']
  readonly currency?: string | null
  readonly parentId?: string | null
  readonly balanceMode?: Account['balanceMode']
}

export interface PostResult {
  readonly journal: Journal
  /** True when the idempotency key had already been used. */
  readonly replayed: boolean
}

/**
 * The ledger's public surface. Documents never build journals by hand; they
 * call `post` with lines produced by a versioned posting rule.
 */
export interface LedgerService {
  createAccount(ctx: Ctx, input: CreateAccountInput): Promise<Account>
  createPeriod(ctx: Ctx, input: CreatePeriodInput): Promise<LedgerPeriod>
  closePeriod(ctx: Ctx, periodId: string): Promise<void>
  reopenPeriod(ctx: Ctx, periodId: string): Promise<void>
  post(ctx: Ctx, input: PostJournalInput): Promise<PostResult>
  reverse(
    ctx: Ctx,
    journalId: string,
    input: { idempotencyKey: string; occurredOn?: string },
  ): Promise<PostResult>
  getJournal(ctx: Ctx, journalId: string): Promise<Journal>
  balanceAsOf(ctx: Ctx, accountId: string, asOf: string, currency?: string): Promise<AccountBalance>
  trialBalance(ctx: Ctx, asOf: string): Promise<TrialBalanceRow[]>
  /** Rebuild every closed period's snapshots from lines, ignoring existing snapshots. */
  rebuild(ctx: Ctx): Promise<void>
}

const ACCOUNT_TYPES: readonly string[] = ['asset', 'liability', 'equity', 'income', 'expense']

function rowToAccount(row: AccountRow): Account {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    code: row.code,
    name: row.name,
    type: row.type as Account['type'],
    normalBalance: row.normal_balance as NormalBalance,
    currency: toNullableString(row.currency),
    parentId: toNullableString(row.parent_id),
    postable: toBoolValue(row.is_postable),
    balanceMode: row.balance_mode as BalanceMode,
  }
}

function rowToPeriod(row: PeriodRow): LedgerPeriod {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    status: row.status as PeriodStatus,
    closedAt: toNullableIso(row.closed_at),
    closedBy: toNullableString(row.closed_by),
  }
}

function rowToJournal(row: JournalRow): Journal {
  const ruleVersion = toNullableBigInt(row.rule_version)
  return {
    id: row.id,
    tenantId: row.tenant_id,
    number: row.number,
    series: row.series,
    currency: row.currency,
    occurredOn: row.occurred_on,
    periodId: row.period_id,
    status: row.status as Journal['status'],
    reversalOf: toNullableString(row.reversal_of),
    rate: toNullableString(row.rate),
    source:
      row.source_type === null || row.source_id === null
        ? null
        : { type: row.source_type, id: row.source_id },
    postedAt: toNullableIso(row.posted_at) ?? '',
    postedBy: row.posted_by,
    ruleId: toNullableString(row.rule_id),
    ruleVersion: ruleVersion === null ? null : Number(ruleVersion),
  }
}

interface HashInput {
  readonly occurredOn: string
  readonly currency: string
  readonly series: string
  readonly memo: string | null
  readonly rate: string | null
  readonly source: JournalSource | null
  readonly rule: PostingRule | undefined
  readonly reversalOf: string | null
  readonly lines: readonly JournalLineInput[]
}

function requestHash(input: HashInput): string {
  const lines = input.lines
    .map((line) => ({
      accountId: line.accountId,
      amount: line.amount.amount.toString(),
      currency: line.amount.currency,
      memo: line.memo ?? null,
    }))
    .sort((a, b) => {
      if (a.accountId !== b.accountId) return a.accountId < b.accountId ? -1 : 1
      if (a.amount !== b.amount) return a.amount < b.amount ? -1 : 1
      return 0
    })
  const canonical = {
    occurredOn: input.occurredOn,
    currency: input.currency,
    series: input.series,
    memo: input.memo,
    rate: input.rate,
    source: input.source,
    rule: input.rule === undefined ? null : { id: input.rule.id, version: input.rule.version },
    reversalOf: input.reversalOf,
    lines,
  }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

export function createLedgerService(runtime: ModuleRuntime): LedgerService {
  const engine = engineForKind(runtime.dialect)

  const dbOf = async (
    ctx: Ctx,
  ): Promise<{ db: Kysely<LedgerDatabase>; tenantId: string; executor: SqlExecutor }> => {
    const scoped = await runtime.resolveDb(ctx)
    return {
      db: kyselyFor<LedgerDatabase>(scoped, engine),
      tenantId: scoped.tenantId,
      executor: scoped.executor,
    }
  }

  async function loadAccount(
    db: Kysely<LedgerDatabase>,
    tenantId: string,
    accountId: string,
  ): Promise<AccountRow> {
    const row = await scopedTable(db, tenantId, 'ledger_account')
      .select()
      .where('id', '=', accountId)
      .executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Account ${accountId} does not exist for this tenant.`,
        fix: 'Create the account first, or correct the account id.',
        details: { accountId },
      })
    }
    return row
  }

  async function loadJournal(
    db: Kysely<LedgerDatabase>,
    tenantId: string,
    journalId: string,
  ): Promise<JournalRow> {
    const row = await scopedTable(db, tenantId, 'ledger_journal')
      .select()
      .where('id', '=', journalId)
      .executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Journal ${journalId} does not exist for this tenant.`,
        fix: 'Correct the journal id, or post the journal first.',
        details: { journalId },
      })
    }
    return row
  }

  async function loadPeriod(
    db: Kysely<LedgerDatabase>,
    tenantId: string,
    periodId: string,
  ): Promise<PeriodRow> {
    const row = await scopedTable(db, tenantId, 'ledger_period')
      .select()
      .where('id', '=', periodId)
      .executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Period ${periodId} does not exist for this tenant.`,
        fix: 'Correct the period id, or create the period first.',
        details: { periodId },
      })
    }
    return row
  }

  async function assertCurrencyKnown(db: Kysely<LedgerDatabase>, code: string): Promise<void> {
    const row = await db
      .selectFrom('ledger_currency')
      .select(['code'])
      .where('code', '=', code)
      .executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.CURRENCY_UNKNOWN,
        message: `Currency ${code} is not in ledger_currency.`,
        fix: 'Add the currency (code and ISO exponent) to ledger_currency before posting in it.',
        details: { currency: code },
      })
    }
  }

  /** The period covering `occurredOn`, shared-locked so a concurrent close waits. */
  async function openPeriodFor(
    db: Kysely<LedgerDatabase>,
    tenantId: string,
    occurredOn: string,
  ): Promise<PeriodRow> {
    const builder = shareLock(
      scopedTable(db, tenantId, 'ledger_period')
        .select()
        .where('starts_on', '<=', occurredOn)
        .where('ends_on', '>=', occurredOn)
        .orderBy('starts_on', 'asc'),
      engine,
    )
    const rows = await builder.execute()
    const period = rows[0]
    if (period === undefined) {
      throw invalidInput(
        `No ledger period covers ${occurredOn}.`,
        { occurredOn },
        'Create an open period covering that date before posting.',
      )
    }
    if (period.status === 'closed') {
      throw new ErpError({
        code: knownErrorCodes.PERIOD_CLOSED,
        message: `Period ${period.starts_on} to ${period.ends_on} is closed; cannot post on ${occurredOn}.`,
        fix: 'Post into an open period, or reopen the closed period with the ledger.period.reopen permission.',
        details: { periodId: period.id, occurredOn },
      })
    }
    return period
  }

  interface FetchedLine {
    readonly accountId: string
    readonly currency: string
    readonly occurredOn: string
    readonly amountMinor: bigint
  }

  interface LineFilter {
    /** Inclusive upper bound on `occurred_on`. */
    readonly asOf?: string
    /** Exclusive lower bound on `occurred_on` (the snapshot date a read starts after). */
    readonly after?: string
    readonly accountId?: string
    readonly currency?: string
  }

  /**
   * Lines of posted/reversed journals, filtered in SQL so a single-account
   * read never loads the tenant's whole ledger.
   */
  async function fetchLines(
    db: Kysely<LedgerDatabase>,
    tenantId: string,
    filter: LineFilter = {},
  ): Promise<FetchedLine[]> {
    let builder = db
      .selectFrom('ledger_line')
      .innerJoin('ledger_journal', (join) =>
        join
          .onRef('ledger_journal.tenant_id', '=', 'ledger_line.tenant_id')
          .onRef('ledger_journal.id', '=', 'ledger_line.journal_id'),
      )
      .select([
        'ledger_line.account_id as account_id',
        'ledger_line.currency as currency',
        'ledger_journal.occurred_on as occurred_on',
        'ledger_line.amount_minor as amount_minor',
      ])
      .where('ledger_line.tenant_id', '=', tenantId)
      .where('ledger_journal.status', 'in', ['posted', 'reversed'])
    if (filter.asOf !== undefined) {
      builder = builder.where('ledger_journal.occurred_on', '<=', filter.asOf)
    }
    if (filter.after !== undefined) {
      builder = builder.where('ledger_journal.occurred_on', '>', filter.after)
    }
    if (filter.accountId !== undefined) {
      builder = builder.where('ledger_line.account_id', '=', filter.accountId)
    }
    if (filter.currency !== undefined) {
      builder = builder.where('ledger_line.currency', '=', filter.currency)
    }
    const rows = await builder.execute()
    return rows.map((row) => ({
      accountId: row.account_id,
      currency: row.currency,
      occurredOn: row.occurred_on,
      amountMinor: toBigIntValue(row.amount_minor),
    }))
  }

  function balanceKey(accountId: string, currency: string): string {
    return `${accountId}::${currency}`
  }

  /** Balances from lines only (no snapshots), optionally bounded by date. */
  async function balancesFromLines(
    db: Kysely<LedgerDatabase>,
    tenantId: string,
    asOf: string,
  ): Promise<Map<string, bigint>> {
    const totals = new Map<string, bigint>()
    for (const line of await fetchLines(db, tenantId, { asOf })) {
      const key = balanceKey(line.accountId, line.currency)
      totals.set(key, (totals.get(key) ?? 0n) + line.amountMinor)
    }
    return totals
  }

  /** Replace the snapshots at one date with balances recomputed from lines. */
  async function writeSnapshots(
    db: Kysely<LedgerDatabase>,
    tenantId: string,
    asOf: string,
  ): Promise<void> {
    const balances = await balancesFromLines(db, tenantId, asOf)
    const snapshots = scopedTable(db, tenantId, 'ledger_snapshot')
    await snapshots.deleteFrom().where('as_of', '=', asOf).execute()
    for (const [key, amount] of balances) {
      if (amount === 0n) continue
      const separator = key.lastIndexOf('::')
      await snapshots.insert({
        account_id: key.slice(0, separator),
        currency: key.slice(separator + 2),
        as_of: asOf,
        balance_minor: amount,
      })
    }
  }

  async function nextNumber(
    db: Kysely<LedgerDatabase>,
    executor: SqlExecutor,
    tenantId: string,
    series: string,
  ): Promise<string> {
    const counters = scopedTable(db, tenantId, 'ledger_counter')
    const existing = await counters.select().where('series', '=', series).executeTakeFirst()
    if (existing === undefined) {
      await insertToleratingUnique(executor, runtime.dialect, async () => {
        await counters.insert({ series, next_value: 0n })
      })
    }
    const locked = await exclusiveLock(
      counters.select().where('series', '=', series),
      engine,
    ).executeTakeFirst()
    if (locked === undefined) {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `Ledger counter for series ${series} vanished mid-allocation.`,
        fix: 'Retry the whole transaction.',
        retryable: true,
      })
    }
    await counters
      .update()
      .set({ next_value: sql<bigint>`next_value + 1` })
      .where('series', '=', series)
      .execute()
    const after = await counters.select().where('series', '=', series).executeTakeFirst()
    if (after === undefined) {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `Ledger counter for series ${series} vanished mid-allocation.`,
        fix: 'Retry the whole transaction.',
        retryable: true,
      })
    }
    return Number(toBigIntValue(after.next_value)).toString().padStart(6, '0')
  }

  async function priorIdempotent(
    db: Kysely<LedgerDatabase>,
    tenantId: string,
    key: string,
    hash: string,
  ): Promise<JournalRow | null> {
    const prior = await scopedTable(db, tenantId, 'ledger_idempotency')
      .select()
      .where('key', '=', key)
      .executeTakeFirst()
    if (prior === undefined) return null
    if (prior.request_hash !== hash) {
      throw new ErpError({
        code: knownErrorCodes.IDEMPOTENCY_CONFLICT,
        message: `Idempotency key ${key} was already used with a different payload.`,
        fix: 'Reuse the original payload with this key, or choose a new key for the new posting.',
        details: { key },
      })
    }
    return loadJournal(db, tenantId, prior.result_journal_id)
  }

  interface PostInternalInput {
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
   * Post-and-seal: header `pending` → lines → seal `status = 'posted'` gated
   * on the complete journal summing to zero. Any failure before the seal
   * leaves at most a `pending` header, never a readable posted journal.
   */
  async function postInternal(
    ctx: Ctx,
    db: Kysely<LedgerDatabase>,
    executor: SqlExecutor,
    tenantId: string,
    input: PostInternalInput,
  ): Promise<PostResult> {
    const prior = await priorIdempotent(db, tenantId, input.idempotencyKey, input.hash)
    if (prior !== null) return { journal: rowToJournal(prior), replayed: true }

    const period = await openPeriodFor(db, tenantId, input.occurredOn)

    const accountIds = [...new Set(input.lines.map((line) => line.accountId))]
    const accountRows = await scopedTable(db, tenantId, 'ledger_account')
      .select()
      .where('id', 'in', accountIds)
      .execute()
    const accounts = new Map(accountRows.map((row) => [row.id, row]))
    for (const accountId of accountIds) {
      const account = accounts.get(accountId)
      if (account === undefined) {
        throw new ErpError({
          code: knownErrorCodes.NOT_FOUND,
          message: `Account ${accountId} does not exist for this tenant.`,
          fix: 'Create the account first, or correct the account id.',
          details: { accountId },
        })
      }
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

    // Locked accounts take their row lock and are checked in this transaction:
    // the resulting balance must stay on the account's normal side.
    const deltas = new Map<string, bigint>()
    for (const line of input.lines) {
      deltas.set(line.accountId, (deltas.get(line.accountId) ?? 0n) + line.amount.amount)
    }
    for (const accountId of accountIds) {
      const account = accounts.get(accountId)
      if (account === undefined || account.balance_mode !== 'locked') continue
      await exclusiveLock(
        scopedTable(db, tenantId, 'ledger_account').select().where('id', '=', accountId),
        engine,
      ).executeTakeFirst()
      const accountLines = await fetchLines(db, tenantId, { accountId, currency: input.currency })
      const current = accountLines.reduce((total, line) => total + line.amountMinor, 0n)
      const resulting = current + (deltas.get(accountId) ?? 0n)
      const violates = account.normal_balance === 'debit' ? resulting < 0n : resulting > 0n
      if (violates) {
        throw new ErpError({
          code: knownErrorCodes.NEGATIVE_BALANCE,
          message: `Posting would breach account ${account.code}: resulting balance ${resulting} minor units of ${input.currency}.`,
          fix: 'Reduce the amount, or post as an actor allowed to overdraw this account.',
          details: { accountId, currency: input.currency, resulting: resulting.toString() },
        })
      }
    }

    const number = await nextNumber(db, executor, tenantId, input.series)
    const now = runtime.clock.now().toISOString()
    const journalId = newId(runtime.clock.now().getTime())
    const journalRow: JournalRow = {
      tenant_id: tenantId,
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
      posted_at: now,
      posted_by: ctx.actor.id,
    }
    await scopedTable(db, tenantId, 'ledger_journal').insert(journalRow)

    const linesTable = scopedTable(db, tenantId, 'ledger_line')
    for (const line of input.lines) {
      await linesTable.insert({
        id: newId(runtime.clock.now().getTime()),
        journal_id: journalId,
        account_id: line.accountId,
        amount_minor: line.amount.amount,
        currency: line.amount.currency,
        memo: line.memo ?? null,
      })
    }

    // The seal: re-sum the complete journal as written, then flip pending→posted.
    const written = await linesTable.select().where('journal_id', '=', journalId).execute()
    const sealTotal = written.reduce((total, row) => total + toBigIntValue(row.amount_minor), 0n)
    if (sealTotal !== 0n || written.length !== input.lines.length) {
      throw new ErpError({
        code: knownErrorCodes.JOURNAL_UNBALANCED,
        message: `Journal ${number} does not seal: lines sum to ${sealTotal} minor units.`,
        fix: 'Adjust the lines until debits equal credits. The journal stays pending and unposted.',
        details: { journalId, imbalance: sealTotal.toString() },
      })
    }
    const sealed = await scopedTable(db, tenantId, 'ledger_journal')
      .update()
      .set({ status: 'posted' })
      .where('id', '=', journalId)
      .where('status', '=', 'pending')
      .execute()
    if (sealed[0] === undefined || sealed[0].numUpdatedRows === 0n) {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `Journal ${number} could not be sealed; it was changed concurrently.`,
        fix: 'Retry the whole transaction.',
        retryable: true,
        details: { journalId },
      })
    }

    const recorded = await insertToleratingUnique(executor, runtime.dialect, async () => {
      await scopedTable(db, tenantId, 'ledger_idempotency').insert({
        key: input.idempotencyKey,
        request_hash: input.hash,
        result_journal_id: journalId,
        created_at: now,
      })
    })
    if (!recorded) {
      // A concurrent posting with the same key won. Rolling back (throwing) is
      // the correct outcome; the retried transaction replays the winner.
      const winner = await scopedTable(db, tenantId, 'ledger_idempotency')
        .select()
        .where('key', '=', input.idempotencyKey)
        .executeTakeFirst()
      if (winner !== undefined && winner.request_hash !== input.hash) {
        throw new ErpError({
          code: knownErrorCodes.IDEMPOTENCY_CONFLICT,
          message: `Idempotency key ${input.idempotencyKey} was already used with a different payload.`,
          fix: 'Reuse the original payload with this key, or choose a new key for the new posting.',
          details: { key: input.idempotencyKey },
        })
      }
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `A concurrent posting used idempotency key ${input.idempotencyKey}.`,
        fix: 'Retry the whole transaction; the retry replays the original journal.',
        retryable: true,
        details: { key: input.idempotencyKey },
      })
    }

    await runtime.audit(ctx, {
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
    await runtime.outbox(ctx, {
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

    return {
      journal: rowToJournal({ ...journalRow, status: 'posted' }),
      replayed: false,
    }
  }

  return {
    async createAccount(ctx: Ctx, input: CreateAccountInput): Promise<Account> {
      assertPermission(ctx, 'ledger.account.write')
      if (input.code.trim().length === 0 || input.name.trim().length === 0) {
        throw invalidInput('An account needs a non-empty code and name.')
      }
      if (!ACCOUNT_TYPES.includes(input.type)) {
        throw invalidInput(`Account type must be one of ${ACCOUNT_TYPES.join(', ')}.`, {
          type: input.type,
        })
      }
      if (input.normalBalance !== 'debit' && input.normalBalance !== 'credit') {
        throw invalidInput(
          `Normal balance must be debit or credit, received ${input.normalBalance}.`,
        )
      }
      const balanceMode = input.balanceMode ?? 'derived'
      if (balanceMode !== 'derived' && balanceMode !== 'locked') {
        throw invalidInput(`Balance mode must be derived or locked, received ${balanceMode}.`)
      }
      const { db, tenantId } = await dbOf(ctx)
      const currency =
        input.currency === null || input.currency === undefined
          ? null
          : normaliseCurrency(input.currency)
      if (currency !== null) await assertCurrencyKnown(db, currency)

      let parent: AccountRow | null = null
      if (input.parentId !== null && input.parentId !== undefined) {
        parent = await loadAccount(db, tenantId, input.parentId)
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
      const effectiveCurrency =
        currency ?? (parent === null ? null : toNullableString(parent.currency))

      const row: AccountRow = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        code: input.code.trim(),
        name: input.name.trim(),
        type: input.type,
        normal_balance: input.normalBalance,
        currency: effectiveCurrency,
        parent_id: parent?.id ?? null,
        is_postable: true,
        balance_mode: balanceMode,
        created_at: runtime.clock.now().toISOString(),
      }
      try {
        await scopedTable(db, tenantId, 'ledger_account').insert(row)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ErpError({
            code: knownErrorCodes.CONFLICT,
            message: `Account code ${row.code} already exists for this tenant.`,
            fix: 'Pick a different code, or use the existing account.',
            details: { code: row.code },
          })
        }
        throw error
      }
      // A parent with children stops accepting postings; leaves take them.
      if (parent !== null && toBoolValue(parent.is_postable)) {
        await scopedTable(db, tenantId, 'ledger_account')
          .update()
          .set({ is_postable: false })
          .where('id', '=', parent.id)
          .execute()
      }
      await runtime.audit(ctx, {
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

    async createPeriod(ctx: Ctx, input: CreatePeriodInput): Promise<LedgerPeriod> {
      assertPermission(ctx, 'ledger.period.write')
      assertDate(input.startsOn, 'startsOn')
      assertDate(input.endsOn, 'endsOn')
      if (input.endsOn < input.startsOn) {
        throw invalidInput(`Period ends ${input.endsOn} before it starts ${input.startsOn}.`, {
          startsOn: input.startsOn,
          endsOn: input.endsOn,
        })
      }
      const { db, tenantId } = await dbOf(ctx)
      const clash = await scopedTable(db, tenantId, 'ledger_period')
        .select()
        .where('starts_on', '<=', input.endsOn)
        .where('ends_on', '>=', input.startsOn)
        .executeTakeFirst()
      if (clash !== undefined) {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Period ${input.startsOn} to ${input.endsOn} overlaps period ${clash.starts_on} to ${clash.ends_on}.`,
          fix: 'Choose a range that does not overlap an existing period.',
          details: { startsOn: input.startsOn, endsOn: input.endsOn },
        })
      }
      const row: PeriodRow = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        starts_on: input.startsOn,
        ends_on: input.endsOn,
        status: 'open',
        closed_at: null,
        closed_by: null,
      }
      try {
        await scopedTable(db, tenantId, 'ledger_period').insert(row)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ErpError({
            code: knownErrorCodes.CONFLICT,
            message: `Period ${input.startsOn} to ${input.endsOn} already exists.`,
            fix: 'Use the existing period.',
            details: { startsOn: input.startsOn, endsOn: input.endsOn },
          })
        }
        throw error
      }
      await runtime.audit(ctx, {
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

    async closePeriod(ctx: Ctx, periodId: string): Promise<void> {
      assertPermission(ctx, 'ledger.period.close')
      const { db, tenantId } = await dbOf(ctx)
      const locked = await exclusiveLock(
        scopedTable(db, tenantId, 'ledger_period').select().where('id', '=', periodId),
        engine,
      ).executeTakeFirst()
      if (locked === undefined) {
        throw new ErpError({
          code: knownErrorCodes.NOT_FOUND,
          message: `Period ${periodId} does not exist for this tenant.`,
          fix: 'Correct the period id, or create the period first.',
          details: { periodId },
        })
      }
      if (locked.status === 'closed') {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Period ${locked.starts_on} to ${locked.ends_on} is already closed.`,
          fix: 'Reopen it first with the ledger.period.reopen permission if you must change it.',
          details: { periodId },
        })
      }
      // Closed periods always form a prefix of the calendar. The snapshot
      // written below is only valid if nothing can later be posted on or
      // before its date, so an earlier period must not still be open.
      const earlierOpen = await scopedTable(db, tenantId, 'ledger_period')
        .select()
        .where('ends_on', '<', locked.starts_on)
        .where('status', '=', 'open')
        .orderBy('starts_on', 'asc')
        .executeTakeFirst()
      if (earlierOpen !== undefined) {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Period ${locked.starts_on} to ${locked.ends_on} cannot close while the earlier period ${earlierOpen.starts_on} to ${earlierOpen.ends_on} is open.`,
          fix: 'Close periods in calendar order: close the earlier period first.',
          details: { periodId, openPeriodId: earlierOpen.id },
        })
      }
      const closedAt = runtime.clock.now().toISOString()
      const updated = await scopedTable(db, tenantId, 'ledger_period')
        .update()
        .set({ status: 'closed', closed_at: closedAt, closed_by: ctx.actor.id })
        .where('id', '=', periodId)
        .where('status', '=', 'open')
        .execute()
      if (updated[0] === undefined || updated[0].numUpdatedRows === 0n) {
        throw new ErpError({
          code: knownErrorCodes.RETRYABLE_CONFLICT,
          message: `Period ${locked.starts_on} to ${locked.ends_on} changed while closing.`,
          fix: 'Retry the whole transaction.',
          retryable: true,
          details: { periodId },
        })
      }
      await writeSnapshots(db, tenantId, locked.ends_on)
      await runtime.audit(ctx, {
        action: 'ledger.period.closed',
        entityType: 'ledger_period',
        entityId: periodId,
        changes: {
          status: { from: 'open', to: 'closed' },
          closed_at: { from: null, to: closedAt },
          closed_by: { from: null, to: ctx.actor.id },
        },
      })
      await runtime.outbox(ctx, {
        type: 'ledger.period.closed',
        payload: { periodId, startsOn: locked.starts_on, endsOn: locked.ends_on },
        aggregateType: 'ledger_period',
        aggregateId: periodId,
      })
    },

    async reopenPeriod(ctx: Ctx, periodId: string): Promise<void> {
      assertPermission(ctx, 'ledger.period.reopen')
      const { db, tenantId } = await dbOf(ctx)
      const period = await loadPeriod(db, tenantId, periodId)
      if (period.status === 'open') {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Period ${period.starts_on} to ${period.ends_on} is already open.`,
          fix: 'Close it with the ledger.period.close permission when the period is finished.',
          details: { periodId },
        })
      }
      // Keep closed periods a prefix of the calendar (see closePeriod).
      const laterClosed = await scopedTable(db, tenantId, 'ledger_period')
        .select()
        .where('starts_on', '>', period.ends_on)
        .where('status', '=', 'closed')
        .orderBy('starts_on', 'desc')
        .executeTakeFirst()
      if (laterClosed !== undefined) {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Period ${period.starts_on} to ${period.ends_on} cannot reopen while the later period ${laterClosed.starts_on} to ${laterClosed.ends_on} is closed.`,
          fix: 'Reopen periods newest first: reopen the later period before this one.',
          details: { periodId, closedPeriodId: laterClosed.id },
        })
      }
      const updated = await scopedTable(db, tenantId, 'ledger_period')
        .update()
        .set({ status: 'open', closed_at: null, closed_by: null })
        .where('id', '=', periodId)
        .where('status', '=', 'closed')
        .execute()
      if (updated[0] === undefined || updated[0].numUpdatedRows === 0n) {
        throw new ErpError({
          code: knownErrorCodes.RETRYABLE_CONFLICT,
          message: `Period ${period.starts_on} to ${period.ends_on} changed while reopening.`,
          fix: 'Retry the whole transaction.',
          retryable: true,
          details: { periodId },
        })
      }
      // Snapshots at or after the reopened period may now be stale; balances
      // fall back to lines until the period closes again.
      await scopedTable(db, tenantId, 'ledger_snapshot')
        .deleteFrom()
        .where('as_of', '>=', period.starts_on)
        .execute()
      await runtime.audit(ctx, {
        action: 'ledger.period.reopened',
        entityType: 'ledger_period',
        entityId: periodId,
        changes: {
          status: { from: 'closed', to: 'open' },
          closed_at: { from: period.closed_at, to: null },
          closed_by: { from: period.closed_by, to: null },
        },
      })
      await runtime.outbox(ctx, {
        type: 'ledger.period.reopened',
        payload: { periodId, startsOn: period.starts_on, endsOn: period.ends_on },
        aggregateType: 'ledger_period',
        aggregateId: periodId,
      })
    },

    async post(ctx: Ctx, input: PostJournalInput): Promise<PostResult> {
      assertPermission(ctx, 'ledger.post')
      if (input.idempotencyKey.trim().length === 0) {
        throw invalidInput('post needs a non-empty idempotencyKey.')
      }
      assertDate(input.occurredOn, 'occurredOn')
      const currency = normaliseCurrency(input.currency)
      if (input.rule !== undefined && input.lines !== undefined) {
        throw invalidInput('post takes either lines or a posting rule, not both.')
      }
      const lines = input.rule !== undefined ? buildLinesFromRules(input.rule) : input.lines
      if (lines === undefined) {
        throw invalidInput('post needs either lines or a posting rule.')
      }
      assertBalanced(lines)
      const lineCurrency = lines[0]?.amount.currency
      if (lineCurrency !== currency) {
        throw invalidInput(
          `Journal currency is ${currency} but its lines are ${lineCurrency ?? 'none'}.`,
          { currency, lineCurrency: lineCurrency ?? null },
        )
      }
      const series = input.series ?? 'GL'
      if (!SERIES_PATTERN.test(series)) {
        throw invalidInput(
          `Series must match ${SERIES_PATTERN.source}, received ${JSON.stringify(series)}.`,
          {
            series,
          },
        )
      }
      const { db, tenantId, executor } = await dbOf(ctx)
      await assertCurrencyKnown(db, currency)
      const hash = requestHash({
        occurredOn: input.occurredOn,
        currency,
        series,
        memo: input.memo ?? null,
        rate: input.rate ?? null,
        source: input.source ?? null,
        rule: input.rule,
        reversalOf: null,
        lines,
      })
      return postInternal(ctx, db, executor, tenantId, {
        occurredOn: input.occurredOn,
        currency,
        lines,
        series,
        memo: input.memo ?? null,
        rate: input.rate ?? null,
        source: input.source ?? null,
        rule: input.rule,
        reversalOf: null,
        idempotencyKey: input.idempotencyKey,
        hash,
      })
    },

    async reverse(
      ctx: Ctx,
      journalId: string,
      input: { idempotencyKey: string; occurredOn?: string },
    ): Promise<PostResult> {
      assertPermission(ctx, 'ledger.reverse')
      if (input.idempotencyKey.trim().length === 0) {
        throw invalidInput('reverse needs a non-empty idempotencyKey.')
      }
      if (input.occurredOn !== undefined) assertDate(input.occurredOn, 'occurredOn')
      const { db, tenantId, executor } = await dbOf(ctx)
      const original = await loadJournal(db, tenantId, journalId)
      const occurredOn = input.occurredOn ?? original.occurred_on
      const memo = `Reversal of ${original.number}`
      const originalLines = await scopedTable(db, tenantId, 'ledger_line')
        .select()
        .where('journal_id', '=', journalId)
        .execute()
      const source =
        original.source_type === null || original.source_id === null
          ? null
          : { type: original.source_type, id: original.source_id }
      const negated: JournalLineInput[] = originalLines.map((row) => ({
        accountId: row.account_id,
        amount: Money.of(toBigIntValue(row.amount_minor), row.currency).negate(),
        ...(row.memo === null ? {} : { memo: row.memo }),
      }))
      const hash = requestHash({
        occurredOn,
        currency: original.currency,
        series: original.series,
        memo,
        rate: null,
        source,
        rule: undefined,
        reversalOf: journalId,
        lines: negated,
      })

      // Replay wins over the already-reversed check below.
      const prior = await priorIdempotent(db, tenantId, input.idempotencyKey, hash)
      if (prior !== null) return { journal: rowToJournal(prior), replayed: true }

      if (original.status === 'reversed') {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Journal ${original.number} has already been reversed.`,
          fix: 'Find the reversal journal; a posted journal can be reversed only once.',
          details: { journalId },
        })
      }
      if (original.status !== 'posted') {
        throw new ErpError({
          code: knownErrorCodes.CONFLICT,
          message: `Journal ${original.number} is ${original.status} and cannot be reversed.`,
          fix: 'Only a posted journal can be reversed.',
          details: { journalId, status: original.status },
        })
      }

      const result = await postInternal(ctx, db, executor, tenantId, {
        occurredOn,
        currency: original.currency,
        lines: negated,
        series: original.series,
        memo,
        rate: null,
        source,
        rule: undefined,
        reversalOf: journalId,
        idempotencyKey: input.idempotencyKey,
        hash,
      })
      if (result.replayed) return result

      const flipped = await scopedTable(db, tenantId, 'ledger_journal')
        .update()
        .set({ status: 'reversed' })
        .where('id', '=', journalId)
        .where('status', '=', 'posted')
        .execute()
      if (flipped[0] === undefined || flipped[0].numUpdatedRows === 0n) {
        throw new ErpError({
          code: knownErrorCodes.RETRYABLE_CONFLICT,
          message: `Journal ${original.number} was already reversed concurrently.`,
          fix: 'Retry the whole transaction; the retry reports the existing reversal.',
          retryable: true,
          details: { journalId },
        })
      }

      await runtime.audit(ctx, {
        action: 'ledger.journal.reversed',
        entityType: 'ledger_journal',
        entityId: journalId,
        changes: {
          status: { from: 'posted', to: 'reversed' },
          reversal_journal_id: { from: null, to: result.journal.id },
        },
      })
      await runtime.outbox(ctx, {
        type: 'ledger.journal.reversed',
        payload: {
          journalId,
          reversalJournalId: result.journal.id,
          number: original.number,
          reversalNumber: result.journal.number,
        },
        aggregateType: 'ledger_journal',
        aggregateId: journalId,
      })
      return result
    },

    async getJournal(ctx: Ctx, journalId: string): Promise<Journal> {
      assertPermission(ctx, 'ledger.read')
      const { db, tenantId } = await dbOf(ctx)
      return rowToJournal(await loadJournal(db, tenantId, journalId))
    },

    async balanceAsOf(
      ctx: Ctx,
      accountId: string,
      asOf: string,
      currency?: string,
    ): Promise<AccountBalance> {
      assertPermission(ctx, 'ledger.read')
      assertDate(asOf, 'asOf')
      const { db, tenantId } = await dbOf(ctx)
      const account = await loadAccount(db, tenantId, accountId)
      const resolvedCurrency =
        currency === undefined ? toNullableString(account.currency) : normaliseCurrency(currency)
      if (resolvedCurrency === null) {
        throw invalidInput(
          `Account ${account.code} accepts more than one currency; pass the currency to read its balance.`,
          { accountId },
        )
      }
      const snapshot = await scopedTable(db, tenantId, 'ledger_snapshot')
        .select()
        .where('account_id', '=', accountId)
        .where('currency', '=', resolvedCurrency)
        .where('as_of', '<=', asOf)
        .orderBy('as_of', 'desc')
        .executeTakeFirst()

      let total = snapshot === undefined ? 0n : toBigIntValue(snapshot.balance_minor)
      const lines = await fetchLines(db, tenantId, {
        asOf,
        accountId,
        currency: resolvedCurrency,
        ...(snapshot === undefined ? {} : { after: snapshot.as_of }),
      })
      for (const line of lines) total += line.amountMinor
      return { accountId, currency: resolvedCurrency, amount: total.toString() }
    },

    async trialBalance(ctx: Ctx, asOf: string): Promise<TrialBalanceRow[]> {
      assertPermission(ctx, 'ledger.read')
      assertDate(asOf, 'asOf')
      const { db, tenantId } = await dbOf(ctx)
      const accounts = await scopedTable(db, tenantId, 'ledger_account').select().execute()
      const accountById = new Map(accounts.map((row) => [row.id, row]))

      // Latest snapshot per account+currency at or before asOf, then lines after it.
      const bases = new Map<string, { amount: bigint; asOf: string }>()
      const snapshots = await scopedTable(db, tenantId, 'ledger_snapshot')
        .select()
        .where('as_of', '<=', asOf)
        .orderBy('as_of', 'asc')
        .execute()
      for (const row of snapshots) {
        bases.set(balanceKey(row.account_id, row.currency), {
          amount: toBigIntValue(row.balance_minor),
          asOf: row.as_of,
        })
      }
      const totals = new Map<string, bigint>(
        [...bases.entries()].map(([key, base]) => [key, base.amount]),
      )
      for (const line of await fetchLines(db, tenantId, { asOf })) {
        const key = balanceKey(line.accountId, line.currency)
        const base = bases.get(key)
        if (base !== undefined && line.occurredOn <= base.asOf) continue
        totals.set(key, (totals.get(key) ?? 0n) + line.amountMinor)
      }

      const rows: TrialBalanceRow[] = []
      for (const [key, amount] of totals) {
        if (amount === 0n) continue
        const separator = key.lastIndexOf('::')
        const accountId = key.slice(0, separator)
        const account = accountById.get(accountId)
        if (account === undefined) continue
        rows.push({
          accountId,
          code: account.code,
          name: account.name,
          type: account.type as TrialBalanceRow['type'],
          currency: key.slice(separator + 2),
          debit: amount > 0n ? amount.toString() : '0',
          credit: amount < 0n ? (-amount).toString() : '0',
        })
      }
      rows.sort((a, b) => {
        if (a.code !== b.code) return a.code < b.code ? -1 : 1
        if (a.currency !== b.currency) return a.currency < b.currency ? -1 : 1
        return 0
      })
      return rows
    },

    async rebuild(ctx: Ctx): Promise<void> {
      assertPermission(ctx, 'ledger.period.write')
      const { db, tenantId } = await dbOf(ctx)
      const closed = await scopedTable(db, tenantId, 'ledger_period')
        .select()
        .where('status', '=', 'closed')
        .orderBy('ends_on', 'asc')
        .execute()
      for (const period of closed) {
        await writeSnapshots(db, tenantId, period.ends_on)
      }
      await runtime.audit(ctx, {
        action: 'ledger.snapshots.rebuilt',
        entityType: 'ledger_period',
        entityId: 'snapshots',
        changes: { periods_rebuilt: { from: null, to: closed.length } },
      })
    },
  }
}

export function ledger(): ModuleManifest<{
  ledger: (runtime: ModuleRuntime) => LedgerService
}> {
  return defineModule({
    id: 'ledger',
    version: '0.1.0',
    tables: ledgerTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: [
      ...tableMigrations(ledgerCurrencyTable),
      ...currencySeedMigrations(),
      ...ledgerTables.slice(1).flatMap((def) => tableMigrations(def)),
    ],
    services: { ledger: createLedgerService },
    emits: [
      'ledger.journal.posted',
      'ledger.journal.reversed',
      'ledger.period.closed',
      'ledger.period.reopened',
    ],
    listensTo: [],
    permissions: [
      'ledger.read',
      'ledger.post',
      'ledger.reverse',
      'ledger.account.write',
      'ledger.period.write',
      'ledger.period.close',
      'ledger.period.reopen',
    ],
  })
}
