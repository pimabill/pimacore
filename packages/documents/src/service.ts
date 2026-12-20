import { approvalsApi } from '@pimacore/approvals'
import {
  type Ctx,
  defineModule,
  type ModuleManifest,
  type ModuleRuntime,
  type Money,
  provide,
  token,
} from '@pimacore/core'
import { ledgerApi } from '@pimacore/ledger'
import { partiesApi } from '@pimacore/parties'
import { addColumnMigration, tableMigrations } from '@pimacore/storage'
import {
  agingReportQuery,
  applyAllocation,
  approveDocument,
  createDocument,
  createPostingRule,
  createTaxCode,
  documentsCommands,
  documentsQueries,
  getDocument,
  issueDocument,
  listDocuments,
  listPostingRules,
  listTaxCodes,
  paidAmounts,
  postDocument,
  recordFiscalResult,
  submitDocument,
  updateDocument,
  verifyDocuments,
  voidDocument,
} from './operations'
import { documentsAddedColumns, documentsFiscalTables, documentsTables } from './schema'
import type {
  AgingInput,
  AgingReport,
  AppliedAllocation,
  CreateDocumentInput,
  CreatePostingRuleInput,
  CreateTaxCodeInput,
  DocumentSummary,
  DocumentsVerifyResult,
  DocumentType,
  ListDocumentsFilter,
  PostableDocumentType,
  PostingRuleSet,
  RecordFiscalResultInput,
  TaxCode,
  UpdateDraftInput,
} from './types'

/** Quotes, orders, invoices, bills, credit notes and receipts. Every method runs a command or query. */
export interface DocumentService {
  /** Create and post an invoice; submitted for approval instead when the approval rule covers it. */
  issueInvoice(ctx: Ctx, input: CreateDocumentInput): Promise<DocumentSummary>
  /** Create and post a document of a postable type, under the same approval rule. */
  issue(ctx: Ctx, type: PostableDocumentType, input: CreateDocumentInput): Promise<DocumentSummary>
  createDraft(ctx: Ctx, type: DocumentType, input: CreateDocumentInput): Promise<DocumentSummary>
  /** Change a draft. Fields left out keep their value; lines, when given, replace all of them. */
  updateDraft(ctx: Ctx, documentId: string, input: UpdateDraftInput): Promise<DocumentSummary>
  submitForApproval(ctx: Ctx, documentId: string): Promise<DocumentSummary>
  approve(ctx: Ctx, documentId: string, note?: string): Promise<DocumentSummary>
  reject(ctx: Ctx, documentId: string, note?: string): Promise<DocumentSummary>
  post(ctx: Ctx, documentId: string): Promise<DocumentSummary>
  void(
    ctx: Ctx,
    documentId: string,
    reason: string,
    reversalDate?: string,
  ): Promise<DocumentSummary>
  /**
   * Record what a fiscal authority answered for a posted document: pending,
   * signed or failed. One record per document and authority; signed is final.
   */
  recordFiscalResult(ctx: Ctx, input: RecordFiscalResultInput): Promise<DocumentSummary>
  get(ctx: Ctx, documentId: string): Promise<DocumentSummary>
  list(ctx: Ctx, filter?: ListDocumentsFilter): Promise<DocumentSummary[]>
  createTaxCode(ctx: Ctx, input: CreateTaxCodeInput): Promise<TaxCode>
  listTaxCodes(ctx: Ctx): Promise<TaxCode[]>
  createPostingRule(ctx: Ctx, input: CreatePostingRuleInput): Promise<PostingRuleSet>
  listPostingRules(ctx: Ctx, documentType?: PostableDocumentType): Promise<PostingRuleSet[]>
  verify(ctx: Ctx): Promise<DocumentsVerifyResult>
  /** Open invoices (receivable) or bills (payable) by party, bucketed by days overdue. */
  aging(ctx: Ctx, input: AgingInput): Promise<AgingReport>
}

/** What other modules may call. Payments settle documents only through this. */
export interface DocumentsInternal {
  get(ctx: Ctx, documentId: string): Promise<DocumentSummary>
  /**
   * Lock the document and settle (positive) or release (negative) part of
   * it. Refuses a document of another party when `partyId` is given.
   */
  applyAllocation(
    ctx: Ctx,
    documentId: string,
    delta: Money,
    partyId?: string,
  ): Promise<AppliedAllocation>
  /** Amount paid per document, in minor units. */
  paidAmounts(ctx: Ctx, documentIds: readonly string[]): Promise<Record<string, bigint>>
  verify(ctx: Ctx): Promise<DocumentsVerifyResult>
}

export const documentsApi = token<DocumentsInternal>('documents')

export function createDocumentsService(runtime: ModuleRuntime): DocumentService {
  return {
    issueInvoice: (ctx, input) => runtime.run(issueDocument, ctx, { type: 'invoice', ...input }),
    issue: (ctx, type, input) => runtime.run(issueDocument, ctx, { type, ...input }),
    createDraft: (ctx, type, input) => runtime.run(createDocument, ctx, { type, ...input }),
    updateDraft: (ctx, documentId, input) =>
      runtime.run(updateDocument, ctx, { documentId, ...input }),
    submitForApproval: (ctx, documentId) => runtime.run(submitDocument, ctx, { documentId }),
    approve: (ctx, documentId, note) =>
      runtime.run(approveDocument, ctx, { documentId, decision: 'approve', note }),
    reject: (ctx, documentId, note) =>
      runtime.run(approveDocument, ctx, { documentId, decision: 'reject', note }),
    post: (ctx, documentId) => runtime.run(postDocument, ctx, { documentId }),
    void: (ctx, documentId, reason, reversalDate) =>
      runtime.run(voidDocument, ctx, { documentId, reason, reversalDate }),
    recordFiscalResult: (ctx, input) => runtime.run(recordFiscalResult, ctx, input),
    get: (ctx, documentId) => runtime.run(getDocument, ctx, { documentId }),
    list: (ctx, filter = {}) => runtime.run(listDocuments, ctx, filter),
    createTaxCode: (ctx, input) => runtime.run(createTaxCode, ctx, input),
    listTaxCodes: (ctx) => runtime.run(listTaxCodes, ctx, {}),
    createPostingRule: (ctx, input) => runtime.run(createPostingRule, ctx, input),
    listPostingRules: (ctx, documentType) => runtime.run(listPostingRules, ctx, { documentType }),
    verify: (ctx) => runtime.run(verifyDocuments, ctx, {}),
    aging: (ctx, input) => runtime.run(agingReportQuery, ctx, input),
  }
}

export function documents(): ModuleManifest<{
  documents: (runtime: ModuleRuntime) => DocumentService
}> {
  return defineModule({
    id: 'documents',
    version: '0.1.0',
    deps: { ledger: ledgerApi, parties: partiesApi, approvals: approvalsApi },
    tables: [...documentsTables, ...documentsFiscalTables].map((def) => ({
      name: def.name,
      tenantScoped: def.tenantScoped,
    })),
    migrations: [
      ...documentsTables.flatMap((def) => tableMigrations(def)),
      ...documentsAddedColumns.map(({ table, column }) => addColumnMigration(table, column)),
      ...documentsFiscalTables.flatMap((def) => tableMigrations(def)),
    ],
    services: { documents: createDocumentsService },
    provides: [
      provide(documentsApi, (runtime) => ({
        get: (ctx, documentId) => runtime.runInternal(getDocument, ctx, { documentId }),
        applyAllocation: (ctx, documentId, delta, partyId) =>
          runtime.runInternal(applyAllocation, ctx, { documentId, delta, partyId }),
        paidAmounts: (ctx, documentIds) => runtime.runInternal(paidAmounts, ctx, { documentIds }),
        verify: (ctx) => runtime.runInternal(verifyDocuments, ctx, {}),
      })),
    ],
    commands: documentsCommands,
    queries: documentsQueries,
    emits: [
      'document.created',
      'document.updated',
      'document.submitted',
      'document.approved',
      'document.rejected',
      'document.posted',
      'document.voided',
      'document.paid',
    ],
    listensTo: [],
    permissions: [
      'documents.read',
      'documents.write',
      'documents.submit',
      'documents.approve',
      'documents.post',
      'documents.void',
      'documents.fiscal',
    ],
  })
}
