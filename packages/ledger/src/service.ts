import {
  type Ctx,
  defineModule,
  type ModuleManifest,
  type ModuleRuntime,
  provide,
  token,
} from '@pimacore/core'
import { addColumnMigration, tableMigrations } from '@pimacore/storage'
import {
  accountActivity,
  balanceAsOf,
  balanceSheetReport,
  closePeriod,
  createAccount,
  createPeriod,
  getAccount,
  getJournal,
  getJournalLines,
  ledgerCommands,
  ledgerQueries,
  listAccounts,
  listJournals,
  listPeriods,
  lockPeriodFor,
  postJournal,
  profitAndLossReport,
  rebuildSnapshots,
  reopenPeriod,
  reverseJournal,
  trialBalance,
  verifyLedger,
} from './operations'
import {
  currencySeedMigrations,
  ledgerAddedColumns,
  ledgerCurrencyTable,
  ledgerTables,
} from './schema'
import type {
  Account,
  AccountActivity,
  AccountActivityInput,
  AccountBalance,
  BalanceSheet,
  BalanceSheetInput,
  CreateAccountInput,
  CreatePeriodInput,
  Journal,
  JournalLine,
  LedgerPeriod,
  LedgerVerifyResult,
  ListJournalsFilter,
  PostJournalInput,
  PostResult,
  ProfitAndLoss,
  ProfitAndLossInput,
  ReverseJournalInput,
  TrialBalanceRow,
} from './types'

/**
 * The ledger's public surface. Every method runs a ledger command or query
 * through the kernel pipeline: permission, validation, savepoint, audit.
 * Documents never build journals by hand; they post through the internal
 * API with lines produced by a versioned posting rule.
 */
export interface LedgerService {
  createAccount(ctx: Ctx, input: CreateAccountInput): Promise<Account>
  getAccount(ctx: Ctx, accountId: string): Promise<Account>
  listAccounts(ctx: Ctx): Promise<Account[]>
  createPeriod(ctx: Ctx, input: CreatePeriodInput): Promise<LedgerPeriod>
  listPeriods(ctx: Ctx): Promise<LedgerPeriod[]>
  closePeriod(ctx: Ctx, periodId: string): Promise<LedgerPeriod>
  reopenPeriod(ctx: Ctx, periodId: string): Promise<LedgerPeriod>
  post(ctx: Ctx, input: PostJournalInput): Promise<PostResult>
  reverse(ctx: Ctx, journalId: string, input: ReverseJournalInput): Promise<PostResult>
  getJournal(ctx: Ctx, journalId: string): Promise<Journal>
  getJournalLines(ctx: Ctx, journalId: string): Promise<JournalLine[]>
  /** Journal headers, newest first, optionally filtered; at most 500 a page. */
  listJournals(ctx: Ctx, filter?: ListJournalsFilter): Promise<Journal[]>
  /** An account's lines over a date range with a running balance, opening and closing balances. */
  accountActivity(ctx: Ctx, input: AccountActivityInput): Promise<AccountActivity>
  balanceAsOf(ctx: Ctx, accountId: string, asOf: string, currency?: string): Promise<AccountBalance>
  trialBalance(ctx: Ctx, asOf: string): Promise<TrialBalanceRow[]>
  /** Income, expenses and net income over a date range, in one currency. */
  profitAndLoss(ctx: Ctx, input: ProfitAndLossInput): Promise<ProfitAndLoss>
  /** Assets, liabilities and equity at the end of a date, in one currency. */
  balanceSheet(ctx: Ctx, input: BalanceSheetInput): Promise<BalanceSheet>
  /** Rebuild every closed period's snapshots from lines, ignoring existing snapshots. */
  rebuild(ctx: Ctx): Promise<{ periodsRebuilt: number }>
  /** Recompute journal balances and snapshots from source rows and report any mismatch. */
  verify(ctx: Ctx): Promise<LedgerVerifyResult>
}

/**
 * What other modules may call. Runs the same commands, without a second
 * permission check: the caller authorized its own public operation, and the
 * actor is still recorded on every journal and audit entry.
 */
export interface LedgerInternal {
  post(ctx: Ctx, input: PostJournalInput): Promise<PostResult>
  reverse(ctx: Ctx, journalId: string, input: ReverseJournalInput): Promise<PostResult>
  getJournal(ctx: Ctx, journalId: string): Promise<Journal>
  /** One account, for modules that let a caller choose where an amount posts. */
  getAccount(ctx: Ctx, accountId: string): Promise<Account>
  /** An account's signed balance at the end of a date, for modules that reconcile to it. */
  balanceAsOf(ctx: Ctx, accountId: string, asOf: string, currency?: string): Promise<AccountBalance>
  verify(ctx: Ctx): Promise<LedgerVerifyResult>
  /**
   * Share-lock the open period covering `occurredOn` and return it. Fails
   * with PERIOD_CLOSED or INVALID_INPUT like a post would. Call it before
   * locking your own rows when the command posts later.
   */
  lockPeriod(ctx: Ctx, occurredOn: string): Promise<LedgerPeriod>
}

export const ledgerApi = token<LedgerInternal>('ledger')

export function createLedgerService(runtime: ModuleRuntime): LedgerService {
  return {
    createAccount: (ctx, input) => runtime.run(createAccount, ctx, input),
    getAccount: (ctx, accountId) => runtime.run(getAccount, ctx, { accountId }),
    listAccounts: (ctx) => runtime.run(listAccounts, ctx, {}),
    createPeriod: (ctx, input) => runtime.run(createPeriod, ctx, input),
    listPeriods: (ctx) => runtime.run(listPeriods, ctx, {}),
    closePeriod: (ctx, periodId) => runtime.run(closePeriod, ctx, { periodId }),
    reopenPeriod: (ctx, periodId) => runtime.run(reopenPeriod, ctx, { periodId }),
    post: (ctx, input) => runtime.run(postJournal, ctx, input),
    reverse: (ctx, journalId, input) => runtime.run(reverseJournal, ctx, { journalId, ...input }),
    getJournal: (ctx, journalId) => runtime.run(getJournal, ctx, { journalId }),
    getJournalLines: (ctx, journalId) => runtime.run(getJournalLines, ctx, { journalId }),
    listJournals: (ctx, filter = {}) => runtime.run(listJournals, ctx, filter),
    accountActivity: (ctx, input) => runtime.run(accountActivity, ctx, input),
    balanceAsOf: (ctx, accountId, asOf, currency) =>
      runtime.run(balanceAsOf, ctx, {
        accountId,
        asOf,
        ...(currency === undefined ? {} : { currency }),
      }),
    trialBalance: (ctx, asOf) => runtime.run(trialBalance, ctx, { asOf }),
    profitAndLoss: (ctx, input) => runtime.run(profitAndLossReport, ctx, input),
    balanceSheet: (ctx, input) => runtime.run(balanceSheetReport, ctx, input),
    rebuild: (ctx) => runtime.run(rebuildSnapshots, ctx, {}),
    verify: (ctx) => runtime.run(verifyLedger, ctx, {}),
  }
}

function createLedgerInternal(runtime: ModuleRuntime): LedgerInternal {
  return {
    post: (ctx, input) => runtime.runInternal(postJournal, ctx, input),
    reverse: (ctx, journalId, input) =>
      runtime.runInternal(reverseJournal, ctx, { journalId, ...input }),
    getJournal: (ctx, journalId) => runtime.runInternal(getJournal, ctx, { journalId }),
    getAccount: (ctx, accountId) => runtime.runInternal(getAccount, ctx, { accountId }),
    balanceAsOf: (ctx, accountId, asOf, currency) =>
      runtime.runInternal(balanceAsOf, ctx, {
        accountId,
        asOf,
        ...(currency === undefined ? {} : { currency }),
      }),
    verify: (ctx) => runtime.runInternal(verifyLedger, ctx, {}),
    lockPeriod: (ctx, occurredOn) => runtime.runInternal(lockPeriodFor, ctx, { occurredOn }),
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
      ...ledgerAddedColumns.map(({ table, column }) => addColumnMigration(table, column)),
    ],
    services: { ledger: createLedgerService },
    provides: [provide(ledgerApi, createLedgerInternal)],
    commands: ledgerCommands,
    queries: ledgerQueries,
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
