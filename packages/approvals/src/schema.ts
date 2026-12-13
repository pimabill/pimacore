import { col, sql, type TableDef, table } from '@pimacore/storage'

export const approvalRuleTable: TableDef = table('approval_rule', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('entity_type').notNull())
  t.column(col.bigint('threshold_minor'))
  t.column(col.text('threshold_currency'))
  t.column(col.bigint('approver_count').notNull())
  t.column(col.longtext('roles_json').notNull())
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.index('ix_approval_rule_entity', ['tenant_id', 'entity_type', 'created_at'])
  t.check(sql`${sql.id('approver_count')} >= 1`)
  t.check(sql`${sql.id('threshold_minor')} is null or ${sql.id('threshold_minor')} >= 0`)
})

export const approvalRequestTable: TableDef = table('approval_request', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('entity_type').notNull())
  t.column(col.text('entity_id').notNull())
  t.column(col.text('status').notNull())
  t.column(col.text('requested_by').notNull())
  t.column(col.bigint('amount_minor'))
  t.column(col.text('amount_currency'))
  t.column(col.text('decide_via'))
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.index('ix_approval_request_status', ['tenant_id', 'status', 'created_at'])
  t.index('ix_approval_request_entity', ['tenant_id', 'entity_type', 'entity_id', 'created_at'])
  t.check(sql`${sql.id('status')} in ('pending', 'approved', 'rejected', 'cancelled')`)
})

export const approvalDecisionTable: TableDef = table('approval_decision', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('request_id').notNull())
  t.column(col.text('actor_id').notNull())
  t.column(col.text('decision').notNull())
  t.column(col.text('note'))
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.unique('uq_approval_decision_actor', ['tenant_id', 'request_id', 'actor_id'])
  t.index('ix_approval_decision_request', ['tenant_id', 'request_id', 'created_at'])
  t.check(sql`${sql.id('decision')} in ('approve', 'reject')`)
  t.foreignKey(['tenant_id', 'request_id'], 'approval_request', ['tenant_id', 'id'])
})

export const approvalsTables: readonly TableDef[] = [
  approvalRuleTable,
  approvalRequestTable,
  approvalDecisionTable,
]
