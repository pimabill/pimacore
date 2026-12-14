import {
  type Ctx,
  ErpError,
  invalidInput,
  knownErrorCodes,
  type ModuleRuntime,
  Money,
  type SqlExecutor,
} from '@pimacore/core'
import {
  type Engine,
  engineForKind,
  exclusiveLock,
  insertToleratingUnique,
  isUniqueViolation,
  type Kysely,
  kyselyFor,
  scopedTable,
  shareLock,
  toBigIntValue,
  toBoolValue,
  toNullableBigInt,
  toNullableIso,
  toNullableString,
} from '@pimacore/storage'
import { balanceKey } from './domain'
import type { LedgerCurrencyRowShape } from './schema'
import type {
  Account,
  AccountType,
  BalanceMode,
  Journal,
  JournalLine,
  LedgerPeriod,
  NormalBalance,
  PeriodStatus,
} from './types'

/**
 * Typed access to the ledger's tables for one tenant. Every query goes
 * through `scopedTable`, so it cannot leave the tenant. Row types stay here:
 * they are not part of the package's public API.
 */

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
  memo: string | null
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

export interface LedgerDatabase {
  ledger_account: AccountRow
  ledger_period: PeriodRow
  ledger_journal: JournalRow
  ledger_line: LineRow
  ledger_snapshot: SnapshotRow
  ledger_idempotency: IdempotencyRow
  ledger_currency: LedgerCurrencyRowShape
}

export function rowToAccount(row: AccountRow): Account {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    code: row.code,
    name: row.name,
    type: row.type as AccountType,
    normalBalance: row.normal_balance as NormalBalance,
    currency: toNullableString(row.currency),
    parentId: toNullableString(row.parent_id),
    postable: toBoolValue(row.is_postable),
    balanceMode: row.balance_mode as BalanceMode,
  }
}

export function rowToPeriod(row: PeriodRow): LedgerPeriod {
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

/** `reversedBy` is the id of the journal that reversed this one, or null. */
export function rowToJournal(row: JournalRow, reversedBy: string | null): Journal {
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
    reversedBy,
    rate: toNullableString(row.rate),
    source:
      row.source_type === null || row.source_id === null
        ? null
        : { type: row.source_type, id: row.source_id },
    postedAt: toNullableIso(row.posted_at) ?? '',
    postedBy: row.posted_by,
    ruleId: toNullableString(row.rule_id),
    ruleVersion: ruleVersion === null ? null : Number(ruleVersion),
    memo: toNullableString(row.memo),
  }
}

export function rowToLine(row: LineRow): JournalLine {
  return {
    id: row.id,
    accountId: row.account_id,
    amount: Money.of(toBigIntValue(row.amount_minor), row.currency),
    memo: toNullableString(row.memo),
  }
}

/** A line on one account, with what an account's activity shows of its journal. */
export interface ActivityRow {
  readonly journalId: string
  readonly series: string
  readonly number: string
  readonly occurredOn: string
  readonly sourceType: string | null
  readonly sourceId: string | null
  readonly memo: string | null
  readonly amountMinor: bigint
}

export interface JournalQuery {
  readonly accountId?: string
  readonly from?: string
  readonly to?: string
  readonly series?: string
  readonly sourceType?: string
  readonly sourceId?: string
  readonly status?: string
  readonly limit: number
  readonly offset: number
}

export interface FetchedLine {
  readonly accountId: string
  readonly currency: string
  readonly occurredOn: string
  readonly amountMinor: bigint
}

export interface LineFilter {
  /** Inclusive upper bound on `occurred_on`. */
  readonly asOf?: string
  /** Exclusive lower bound on `occurred_on` (the snapshot date a read starts after). */
  readonly after?: string
  readonly accountId?: string
  readonly currency?: string
}

function notFound(entity: string, id: string, fix: string, key: string): ErpError {
  return new ErpError({
    code: knownErrorCodes.NOT_FOUND,
    message: `${entity} ${id} does not exist for this tenant.`,
    fix,
    details: { [key]: id },
  })
}

export function accountNotFound(accountId: string): ErpError {
  return notFound(
    'Account',
    accountId,
    'Create the account first, or correct the account id.',
    'accountId',
  )
}

export class LedgerStore {
  readonly engine: Engine

  constructor(
    readonly db: Kysely<LedgerDatabase>,
    readonly tenantId: string,
    readonly executor: SqlExecutor,
    readonly runtime: ModuleRuntime,
  ) {
    this.engine = engineForKind(runtime.dialect)
  }

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<LedgerStore> {
    const scoped = await runtime.resolveDb(ctx)
    const db = kyselyFor<LedgerDatabase>(scoped, engineForKind(runtime.dialect))
    return new LedgerStore(db, scoped.tenantId, scoped.executor, runtime)
  }

  table<T extends Exclude<keyof LedgerDatabase, 'ledger_currency'>>(name: T) {
    return scopedTable(this.db, this.tenantId, name)
  }

  /** Insert, mapping a unique violation to `CONFLICT` with the given message and fix. */
  async insertUnique(
    insert: () => Promise<unknown>,
    conflict: { message: string; fix: string; details: Record<string, unknown> },
  ): Promise<void> {
    try {
      await insert()
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ErpError({ code: knownErrorCodes.CONFLICT, ...conflict })
      }
      throw error
    }
  }

  async account(accountId: string): Promise<AccountRow> {
    const row = await this.table('ledger_account')
      .select()
      .where('id', '=', accountId)
      .executeTakeFirst()
    if (row === undefined) throw accountNotFound(accountId)
    return row
  }

  async accounts(accountIds: readonly string[]): Promise<Map<string, AccountRow>> {
    if (accountIds.length === 0) return new Map()
    const rows = await this.table('ledger_account').select().where('id', 'in', accountIds).execute()
    return new Map(rows.map((row) => [row.id, row]))
  }

  async allAccounts(): Promise<AccountRow[]> {
    return this.table('ledger_account').select().orderBy('code', 'asc').execute()
  }

  /** Row-lock accounts in id order, the last step of the cross-module lock order. */
  async lockAccounts(accountIds: readonly string[]): Promise<void> {
    for (const accountId of [...accountIds].sort()) {
      await exclusiveLock(
        this.table('ledger_account').select().where('id', '=', accountId),
        this.engine,
      ).executeTakeFirst()
    }
  }

  async markNotPostable(accountId: string): Promise<void> {
    await this.table('ledger_account')
      .update()
      .set({ is_postable: false })
      .where('id', '=', accountId)
      .execute()
  }

  async journal(journalId: string): Promise<JournalRow> {
    const row = await this.table('ledger_journal')
      .select()
      .where('id', '=', journalId)
      .executeTakeFirst()
    if (row === undefined) {
      throw notFound(
        'Journal',
        journalId,
        'Correct the journal id, or post the journal first.',
        'journalId',
      )
    }
    return row
  }

  /** For each of these journals that has been reversed, the id of its reversal. */
  async reversalsOf(journalIds: readonly string[]): Promise<Map<string, string>> {
    if (journalIds.length === 0) return new Map()
    const rows = await this.table('ledger_journal')
      .select()
      .where('reversal_of', 'in', [...journalIds])
      .execute()
    const out = new Map<string, string>()
    for (const row of rows) {
      const original = toNullableString(row.reversal_of)
      if (original !== null) out.set(original, row.id)
    }
    return out
  }

  /** Journals as the API returns them, each with the journal that reversed it. */
  async toJournals(rows: readonly JournalRow[]): Promise<Journal[]> {
    const reversals = await this.reversalsOf(rows.map((row) => row.id))
    return rows.map((row) => rowToJournal(row, reversals.get(row.id) ?? null))
  }

  /** Journal headers, newest first. */
  async journals(query: JournalQuery): Promise<JournalRow[]> {
    let builder = this.table('ledger_journal').select()
    if (query.accountId !== undefined) {
      const accountId = query.accountId
      builder = builder.where('id', 'in', (eb) =>
        eb
          .selectFrom('ledger_line')
          .select('ledger_line.journal_id')
          .where('ledger_line.tenant_id', '=', this.tenantId)
          .where('ledger_line.account_id', '=', accountId),
      )
    }
    if (query.from !== undefined) builder = builder.where('occurred_on', '>=', query.from)
    if (query.to !== undefined) builder = builder.where('occurred_on', '<=', query.to)
    if (query.series !== undefined) builder = builder.where('series', '=', query.series)
    if (query.sourceType !== undefined)
      builder = builder.where('source_type', '=', query.sourceType)
    if (query.sourceId !== undefined) builder = builder.where('source_id', '=', query.sourceId)
    if (query.status !== undefined) builder = builder.where('status', '=', query.status)
    return builder
      .orderBy('occurred_on', 'desc')
      .orderBy('posted_at', 'desc')
      .orderBy('id', 'desc')
      .limit(query.limit)
      .offset(query.offset)
      .execute()
  }

  /** An account's lines in one currency between two dates, both inclusive, in posting order. */
  async activity(
    accountId: string,
    currency: string,
    from: string,
    to: string,
  ): Promise<ActivityRow[]> {
    const rows = await this.db
      .selectFrom('ledger_line')
      .innerJoin('ledger_journal', (join) =>
        join
          .onRef('ledger_journal.tenant_id', '=', 'ledger_line.tenant_id')
          .onRef('ledger_journal.id', '=', 'ledger_line.journal_id'),
      )
      .select((eb) => [
        'ledger_journal.id as journal_id',
        'ledger_journal.series as series',
        'ledger_journal.number as number',
        'ledger_journal.occurred_on as occurred_on',
        'ledger_journal.source_type as source_type',
        'ledger_journal.source_id as source_id',
        // A line's own memo, else the journal's.
        eb.fn.coalesce('ledger_line.memo', 'ledger_journal.memo').as('memo'),
        'ledger_line.amount_minor as amount_minor',
      ])
      .where('ledger_line.tenant_id', '=', this.tenantId)
      .where('ledger_line.account_id', '=', accountId)
      .where('ledger_line.currency', '=', currency)
      .where('ledger_journal.status', 'in', ['posted', 'reversed'])
      .where('ledger_journal.occurred_on', '>=', from)
      .where('ledger_journal.occurred_on', '<=', to)
      .orderBy('ledger_journal.occurred_on')
      .orderBy('ledger_journal.posted_at')
      .orderBy('ledger_journal.id')
      .orderBy('ledger_line.id')
      .execute()
    return rows.map((row) => ({
      journalId: row.journal_id,
      series: row.series,
      number: row.number,
      occurredOn: row.occurred_on,
      sourceType: toNullableString(row.source_type),
      sourceId: toNullableString(row.source_id),
      memo: toNullableString(row.memo),
      amountMinor: toBigIntValue(row.amount_minor),
    }))
  }

  async journalLines(journalId: string): Promise<LineRow[]> {
    return this.table('ledger_line')
      .select()
      .where('journal_id', '=', journalId)
      .orderBy('id')
      .execute()
  }

  async period(periodId: string, options: { lock?: boolean } = {}): Promise<PeriodRow> {
    const query = this.table('ledger_period').select().where('id', '=', periodId)
    const row = await (options.lock === true
      ? exclusiveLock(query, this.engine)
      : query
    ).executeTakeFirst()
    if (row === undefined) {
      throw notFound(
        'Period',
        periodId,
        'Correct the period id, or create the period first.',
        'periodId',
      )
    }
    return row
  }

  async periods(): Promise<PeriodRow[]> {
    return this.table('ledger_period').select().orderBy('starts_on', 'asc').execute()
  }

  async overlappingPeriod(startsOn: string, endsOn: string): Promise<PeriodRow | undefined> {
    return this.table('ledger_period')
      .select()
      .where('starts_on', '<=', endsOn)
      .where('ends_on', '>=', startsOn)
      .executeTakeFirst()
  }

  async earliestOpenBefore(startsOn: string): Promise<PeriodRow | undefined> {
    return this.table('ledger_period')
      .select()
      .where('ends_on', '<', startsOn)
      .where('status', '=', 'open')
      .orderBy('starts_on', 'asc')
      .executeTakeFirst()
  }

  async latestClosedAfter(endsOn: string): Promise<PeriodRow | undefined> {
    return this.table('ledger_period')
      .select()
      .where('starts_on', '>', endsOn)
      .where('status', '=', 'closed')
      .orderBy('starts_on', 'desc')
      .executeTakeFirst()
  }

  async closedPeriods(): Promise<PeriodRow[]> {
    return this.table('ledger_period')
      .select()
      .where('status', '=', 'closed')
      .orderBy('ends_on', 'asc')
      .execute()
  }

  /** The period covering `occurredOn`, share-locked so a concurrent close waits. */
  async openPeriodFor(occurredOn: string): Promise<PeriodRow> {
    const rows = await shareLock(
      this.table('ledger_period')
        .select()
        .where('starts_on', '<=', occurredOn)
        .where('ends_on', '>=', occurredOn)
        .orderBy('starts_on', 'asc'),
      this.engine,
    ).execute()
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

  /** Flip a period's status, failing retryably if it changed underneath. */
  async setPeriodStatus(
    period: PeriodRow,
    to: { status: 'open' | 'closed'; closed_at: string | null; closed_by: string | null },
  ): Promise<void> {
    const updated = await this.table('ledger_period')
      .update()
      .set(to)
      .where('id', '=', period.id)
      .where('status', '=', period.status)
      .execute()
    if (updated[0] === undefined || updated[0].numUpdatedRows === 0n) {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `Period ${period.starts_on} to ${period.ends_on} changed concurrently.`,
        fix: 'Retry the whole transaction.',
        retryable: true,
        details: { periodId: period.id },
      })
    }
  }

  async assertCurrencyKnown(code: string): Promise<void> {
    const row = await this.db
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

  /**
   * Lines of posted and reversed journals, filtered in SQL so a
   * single-account read never loads the tenant's whole ledger.
   */
  async fetchLines(filter: LineFilter = {}): Promise<FetchedLine[]> {
    let builder = this.db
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
      .where('ledger_line.tenant_id', '=', this.tenantId)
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

  /** Balances from lines only (no snapshots), up to and including `asOf`. */
  async balancesFromLines(asOf: string): Promise<Map<string, bigint>> {
    const totals = new Map<string, bigint>()
    for (const line of await this.fetchLines({ asOf })) {
      const key = balanceKey(line.accountId, line.currency)
      totals.set(key, (totals.get(key) ?? 0n) + line.amountMinor)
    }
    return totals
  }

  /**
   * Signed balance of every account and currency at the end of `asOf`: the
   * latest snapshot at or before the date, plus lines after it.
   */
  async balancesAt(asOf: string): Promise<Map<string, bigint>> {
    const bases = new Map<string, { amount: bigint; asOf: string }>()
    for (const row of await this.snapshots({ atOrBefore: asOf })) {
      bases.set(balanceKey(row.account_id, row.currency), {
        amount: toBigIntValue(row.balance_minor),
        asOf: row.as_of,
      })
    }
    const totals = new Map<string, bigint>(
      [...bases.entries()].map(([key, base]) => [key, base.amount]),
    )
    for (const line of await this.fetchLines({ asOf })) {
      const key = balanceKey(line.accountId, line.currency)
      const base = bases.get(key)
      if (base !== undefined && line.occurredOn <= base.asOf) continue
      totals.set(key, (totals.get(key) ?? 0n) + line.amountMinor)
    }
    return totals
  }

  /** Signed movement per account in one currency between two dates, both inclusive, summed in SQL. */
  async movements(from: string, to: string, currency: string): Promise<Map<string, bigint>> {
    const rows = await this.db
      .selectFrom('ledger_line')
      .innerJoin('ledger_journal', (join) =>
        join
          .onRef('ledger_journal.tenant_id', '=', 'ledger_line.tenant_id')
          .onRef('ledger_journal.id', '=', 'ledger_line.journal_id'),
      )
      .select((eb) => [
        'ledger_line.account_id as account_id',
        eb.fn.sum<bigint>('ledger_line.amount_minor').as('total'),
      ])
      .where('ledger_line.tenant_id', '=', this.tenantId)
      .where('ledger_line.currency', '=', currency)
      .where('ledger_journal.status', 'in', ['posted', 'reversed'])
      .where('ledger_journal.occurred_on', '>=', from)
      .where('ledger_journal.occurred_on', '<=', to)
      .groupBy('ledger_line.account_id')
      .execute()
    return new Map(
      rows.map((row) => [balanceKey(row.account_id, currency), toBigIntValue(row.total)]),
    )
  }

  async snapshots(filter: { asOf?: string; atOrBefore?: string } = {}): Promise<SnapshotRow[]> {
    let query = this.table('ledger_snapshot').select()
    if (filter.asOf !== undefined) query = query.where('as_of', '=', filter.asOf)
    if (filter.atOrBefore !== undefined) query = query.where('as_of', '<=', filter.atOrBefore)
    return query.orderBy('as_of', 'asc').execute()
  }

  async latestSnapshot(
    accountId: string,
    currency: string,
    asOf: string,
  ): Promise<SnapshotRow | undefined> {
    return this.table('ledger_snapshot')
      .select()
      .where('account_id', '=', accountId)
      .where('currency', '=', currency)
      .where('as_of', '<=', asOf)
      .orderBy('as_of', 'desc')
      .executeTakeFirst()
  }

  /** Replace the snapshots at one date with balances recomputed from lines. */
  async writeSnapshots(asOf: string): Promise<void> {
    const balances = await this.balancesFromLines(asOf)
    const snapshots = this.table('ledger_snapshot')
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

  async deleteSnapshotsFrom(date: string): Promise<void> {
    await this.table('ledger_snapshot').deleteFrom().where('as_of', '>=', date).execute()
  }

  /** The journal recorded under an idempotency key, or null. A different payload is a conflict. */
  async priorIdempotent(key: string, hash: string): Promise<JournalRow | null> {
    const prior = await this.table('ledger_idempotency')
      .select()
      .where('key', '=', key)
      .executeTakeFirst()
    if (prior === undefined) return null
    if (prior.request_hash !== hash) throw idempotencyConflict(key)
    return this.journal(prior.result_journal_id)
  }

  /**
   * Record the key. Losing a race to a concurrent posting rolls back with a
   * retryable error; the retried transaction then replays the winner.
   */
  async recordIdempotency(
    key: string,
    hash: string,
    journalId: string,
    now: string,
  ): Promise<void> {
    const recorded = await insertToleratingUnique(this.executor, this.runtime.dialect, async () => {
      await this.table('ledger_idempotency').insert({
        key,
        request_hash: hash,
        result_journal_id: journalId,
        created_at: now,
      })
    })
    if (recorded) return
    const winner = await this.table('ledger_idempotency')
      .select()
      .where('key', '=', key)
      .executeTakeFirst()
    if (winner !== undefined && winner.request_hash !== hash) throw idempotencyConflict(key)
    throw new ErpError({
      code: knownErrorCodes.RETRYABLE_CONFLICT,
      message: `A concurrent posting used idempotency key ${key}.`,
      fix: 'Retry the whole transaction; the retry replays the original journal.',
      retryable: true,
      details: { key },
    })
  }

  /** Change a journal's status only if it is still `from`; otherwise fail retryably. */
  async transitionJournal(
    journalId: string,
    from: Journal['status'],
    to: Journal['status'],
    label: string,
  ): Promise<void> {
    const updated = await this.table('ledger_journal')
      .update()
      .set({ status: to })
      .where('id', '=', journalId)
      .where('status', '=', from)
      .execute()
    if (updated[0] === undefined || updated[0].numUpdatedRows === 0n) {
      throw new ErpError({
        code: knownErrorCodes.RETRYABLE_CONFLICT,
        message: `Journal ${label} changed concurrently.`,
        fix: 'Retry the whole transaction.',
        retryable: true,
        details: { journalId },
      })
    }
  }

  /** Every journal's line total, for `verify`. */
  async journalTotals(): Promise<
    { id: string; number: string; status: string; lines: number; total: bigint }[]
  > {
    const journals = await this.table('ledger_journal').select().orderBy('id').execute()
    const sums = await this.db
      .selectFrom('ledger_line')
      .select((eb) => [
        'journal_id',
        eb.fn.sum<bigint>('amount_minor').as('total'),
        eb.fn.countAll<bigint>().as('lines'),
      ])
      .where('tenant_id', '=', this.tenantId)
      .groupBy('journal_id')
      .execute()
    const totals = new Map(
      sums.map((row) => [
        row.journal_id,
        { lines: Number(toBigIntValue(row.lines)), total: toBigIntValue(row.total) },
      ]),
    )
    return journals.map((journal) => ({
      id: journal.id,
      number: journal.number,
      status: journal.status,
      ...(totals.get(journal.id) ?? { lines: 0, total: 0n }),
    }))
  }
}

function idempotencyConflict(key: string): ErpError {
  return new ErpError({
    code: knownErrorCodes.IDEMPOTENCY_CONFLICT,
    message: `Idempotency key ${key} was already used with a different payload.`,
    fix: 'Reuse the original payload with this key, or choose a new key for the new posting.',
    details: { key },
  })
}
