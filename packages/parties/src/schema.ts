import { col, sql, type TableDef, table } from '@pimacore/storage'

export const partyTable: TableDef = table('party', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('kind').notNull())
  t.column(col.text('display_name').notNull())
  t.column(col.text('legal_name'))
  t.column(col.text('tax_id'))
  t.column(col.timestamp('created_at').notNull())
  t.primaryKey('tenant_id', 'id')
  t.index('ix_party_tax_id', ['tenant_id', 'tax_id'])
  t.check(sql`${sql.id('kind')} in ('person', 'organisation')`)
})

export const partyRoleTable: TableDef = table('party_role', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('party_id').notNull())
  t.column(col.text('role').notNull())
  t.primaryKey('tenant_id', 'party_id', 'role')
  t.check(sql`${sql.id('role')} in ('customer', 'supplier', 'employee', 'other')`)
  t.foreignKey(['tenant_id', 'party_id'], 'party', ['tenant_id', 'id'])
})

export const partyAddressTable: TableDef = table('party_address', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('party_id').notNull())
  t.column(col.text('kind').notNull())
  t.column(col.text('line1').notNull())
  t.column(col.text('line2'))
  t.column(col.text('city').notNull())
  t.column(col.text('region'))
  t.column(col.text('postal_code'))
  t.column(col.text('country').notNull())
  t.primaryKey('tenant_id', 'id')
  t.index('ix_party_address_party', ['tenant_id', 'party_id'])
  t.check(sql`${sql.id('kind')} in ('billing', 'shipping', 'other')`)
  t.foreignKey(['tenant_id', 'party_id'], 'party', ['tenant_id', 'id'])
})

export const partyContactTable: TableDef = table('party_contact', (t) => {
  t.column(col.text('tenant_id').notNull())
  t.column(col.text('id').notNull())
  t.column(col.text('party_id').notNull())
  t.column(col.text('kind').notNull())
  t.column(col.text('value').notNull())
  t.column(col.text('label'))
  t.primaryKey('tenant_id', 'id')
  t.index('ix_party_contact_party', ['tenant_id', 'party_id'])
  t.check(sql`${sql.id('kind')} in ('email', 'phone', 'other')`)
  t.foreignKey(['tenant_id', 'party_id'], 'party', ['tenant_id', 'id'])
})

export const partiesTables: readonly TableDef[] = [
  partyTable,
  partyRoleTable,
  partyAddressTable,
  partyContactTable,
]
