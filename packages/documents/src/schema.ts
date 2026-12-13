import { col, sql, type TableDef, table } from '@pimacore/storage'

export const documentTable: TableDef = table('document', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('type').notNull())
  t.column(col.text('series').notNull())
  t.column(col.text('number').notNull())
  t.column(col.text('party_id').notNull())
  t.column(col.text('currency').notNull())
  t.column(col.text('status').notNull())
  t.column(col.text('occurred_on').notNull())
  t.column(col.bigint('subtotal_minor').notNull())
  t.column(col.bigint('tax_minor').notNull())
  t.column(col.bigint('total_minor').notNull())
  t.column(col.bigint('paid_minor').notNull().default(0))
  t.column(col.text('journal_id'))
  t.column(col.text('rule_id'))
  t.column(col.bigint('rule_version'))
  t.column(col.text('void_reason'))
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_document_number', ['tenant_id', 'series', 'type', 'number'])
  t.index('ix_document_party', ['tenant_id', 'party_id', 'status'])
  t.index('ix_document_status', ['tenant_id', 'status', 'occurred_on'])
  t.check(sql`${sql.id('type')} in ('quote', 'order', 'invoice', 'bill', 'credit_note', 'receipt')`)
  t.check(
    sql`${sql.id('status')} in ('draft', 'pending_approval', 'approved', 'posted', 'partially_paid', 'paid', 'void')`,
  )
})

export const documentLineTable: TableDef = table('document_line', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('document_id').notNull())
  t.column(col.text('description').notNull())
  t.column(col.text('item_id'))
  t.column(col.text('quantity').notNull())
  t.column(col.bigint('unit_price_minor').notNull())
  t.column(col.text('currency').notNull())
  t.column(col.bigint('amount_minor').notNull())
  t.column(col.bigint('tax_minor').notNull())
  t.column(col.text('tax_code'))
  t.column(col.bigint('sort_order').notNull().default(0))
  t.primaryKey('tenant_id', 'id')
  t.index('ix_document_line_document', ['tenant_id', 'document_id', 'sort_order'])
  t.foreignKey(['tenant_id', 'document_id'], 'document', ['tenant_id', 'id'])
})

export const documentLinkTable: TableDef = table('document_link', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('document_id').notNull())
  t.column(col.text('linked_document_id').notNull())
  t.column(col.text('kind').notNull())
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_document_link', ['tenant_id', 'document_id', 'linked_document_id', 'kind'])
  t.foreignKey(['tenant_id', 'document_id'], 'document', ['tenant_id', 'id'])
  t.foreignKey(['tenant_id', 'linked_document_id'], 'document', ['tenant_id', 'id'])
})

export const documentCounterTable: TableDef = table('document_counter', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('series').notNull())
  t.column(col.text('document_type').notNull())
  t.column(col.bigint('next_value').notNull().default(0))
  t.primaryKey('tenant_id', 'series', 'document_type')
})

export const documentIdempotencyTable: TableDef = table('document_idempotency', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('key').notNull())
  t.column(col.text('request_hash').notNull())
  t.column(col.text('document_id').notNull())
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'key')
  t.foreignKey(['tenant_id', 'document_id'], 'document', ['tenant_id', 'id'])
})

export const postingRuleSetTable: TableDef = table('posting_rule_set', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('document_type').notNull())
  // '' is the default rule for a type when a document has no specific tax code.
  t.column(col.text('tax_code').notNull().default(''))
  t.column(col.bigint('version').notNull())
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_posting_rule_version', ['tenant_id', 'document_type', 'tax_code', 'version'])
  t.index('ix_posting_rule_lookup', ['tenant_id', 'document_type', 'tax_code', 'version'])
  t.check(sql`${sql.id('version')} >= 1`)
})

export const postingRuleLegTable: TableDef = table('posting_rule_leg', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('rule_set_id').notNull())
  t.column(col.text('role').notNull())
  t.column(col.text('account_id').notNull())
  t.column(col.text('direction').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_posting_rule_leg_role', ['tenant_id', 'rule_set_id', 'role'])
  t.check(sql`${sql.id('direction')} in ('debit', 'credit')`)
  t.foreignKey(['tenant_id', 'rule_set_id'], 'posting_rule_set', ['tenant_id', 'id'])
})

export const taxCodeTable: TableDef = table('tax_code', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('code').notNull())
  t.column(col.text('name').notNull())
  t.column(col.bigint('rate_bps').notNull())
  t.column(col.bool('active').notNull().default(true))
  t.primaryKey('tenant_id', 'code')
  t.check(sql`${sql.id('rate_bps')} >= 0`)
})

export const documentsTables: readonly TableDef[] = [
  documentTable,
  documentLineTable,
  documentLinkTable,
  documentCounterTable,
  documentIdempotencyTable,
  postingRuleSetTable,
  postingRuleLegTable,
  taxCodeTable,
]
