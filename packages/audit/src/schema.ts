import { col, sql, type TableDef, table } from '@pimacore/storage'

export const auditEventTable: TableDef = table('audit_event', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.bigint('seq').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('actor_id').notNull())
  t.column(col.text('actor_type').notNull())
  t.column(col.text('action').notNull())
  t.column(col.text('entity_type').notNull())
  t.column(col.text('entity_id').notNull())
  t.column(col.longtext('changes').notNull())
  t.column(col.text('request_id'))
  // Text, not timestamp: the event hash covers this exact ISO string, and
  // timestamp columns do not round-trip lexically across engines (PostgreSQL
  // returns local-time Dates, MySQL renders 'YYYY-MM-DD HH:MM:SS.ffffff').
  t.column(col.text('at').notNull())
  t.column(col.text('hash').notNull())
  t.column(col.text('prev_hash'))
  t.primaryKey('tenant_id', 'seq')
  t.unique('uq_audit_event_id', ['tenant_id', 'id'])
  t.index('ix_audit_event_entity', ['tenant_id', 'entity_type', 'entity_id', 'seq'])
  t.check(sql`${sql.id('actor_type')} in ('user', 'system', 'api_key')`)
  t.check(sql`${sql.id('seq')} > 0`)
})

export const auditAnchorTable: TableDef = table('audit_anchor', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.bigint('from_seq').notNull())
  t.column(col.bigint('to_seq').notNull())
  t.column(col.text('root_hash').notNull())
  t.column(col.timestamp('created_at').notNull())
  t.column(col.text('sink_ref'))
  t.primaryKey('tenant_id', 'from_seq')
  t.check(sql`${sql.id('to_seq')} >= ${sql.id('from_seq')}`)
})

export const auditCounterTable: TableDef = table('audit_counter', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.bigint('last_seq').notNull().default(0))
  t.primaryKey('tenant_id')
})

export const auditPartitionTable: TableDef = table('audit_partition', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('month').notNull())
  t.column(col.bigint('event_count').notNull())
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'month')
})

export const auditTables: readonly TableDef[] = [
  auditEventTable,
  auditAnchorTable,
  auditCounterTable,
  auditPartitionTable,
]
