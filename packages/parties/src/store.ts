import {
  type Ctx,
  ErpError,
  knownErrorCodes,
  type ModuleRuntime,
  type SqlExecutor,
} from '@pimacore/core'
import {
  engineForKind,
  insertToleratingUnique,
  type Kysely,
  kyselyFor,
  scopedTable,
  toNullableIso,
  toNullableString,
} from '@pimacore/storage'
import type { Address, Contact, Party, PartyKind, PartyRole } from './types'

/** Typed access to the party tables for one tenant. Not part of the public API. */

export interface PartyRow {
  tenant_id: string
  id: string
  kind: string
  display_name: string
  legal_name: string | null
  tax_id: string | null
  created_at: string
}

export interface PartyRoleRow {
  tenant_id: string
  party_id: string
  role: string
}

export interface PartyAddressRow {
  tenant_id: string
  id: string
  party_id: string
  kind: string
  line1: string
  line2: string | null
  city: string
  region: string | null
  postal_code: string | null
  country: string
}

export interface PartyContactRow {
  tenant_id: string
  id: string
  party_id: string
  kind: string
  value: string
  label: string | null
}

export interface PartiesDatabase {
  party: PartyRow
  party_role: PartyRoleRow
  party_address: PartyAddressRow
  party_contact: PartyContactRow
}

export function rowToParty(row: PartyRow, roles: readonly PartyRole[]): Party {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    kind: row.kind as PartyKind,
    displayName: row.display_name,
    legalName: toNullableString(row.legal_name),
    taxId: toNullableString(row.tax_id),
    roles,
    createdAt: toNullableIso(row.created_at) ?? row.created_at,
  }
}

export function rowToAddress(row: PartyAddressRow): Address {
  return {
    id: row.id,
    partyId: row.party_id,
    kind: row.kind as Address['kind'],
    line1: row.line1,
    line2: toNullableString(row.line2),
    city: row.city,
    region: toNullableString(row.region),
    postalCode: toNullableString(row.postal_code),
    country: row.country,
  }
}

export function rowToContact(row: PartyContactRow): Contact {
  return {
    id: row.id,
    partyId: row.party_id,
    kind: row.kind as Contact['kind'],
    value: row.value,
    label: toNullableString(row.label),
  }
}

export class PartiesStore {
  constructor(
    readonly db: Kysely<PartiesDatabase>,
    readonly tenantId: string,
    readonly executor: SqlExecutor,
    readonly runtime: ModuleRuntime,
  ) {}

  static async open(runtime: ModuleRuntime, ctx: Ctx): Promise<PartiesStore> {
    const scoped = await runtime.resolveDb(ctx)
    const db = kyselyFor<PartiesDatabase>(scoped, engineForKind(runtime.dialect))
    return new PartiesStore(db, scoped.tenantId, scoped.executor, runtime)
  }

  table<T extends keyof PartiesDatabase>(name: T) {
    return scopedTable(this.db, this.tenantId, name)
  }

  async party(partyId: string): Promise<PartyRow> {
    const row = await this.table('party').select().where('id', '=', partyId).executeTakeFirst()
    if (row === undefined) {
      throw new ErpError({
        code: knownErrorCodes.NOT_FOUND,
        message: `Party ${partyId} does not exist for this tenant.`,
        fix: 'Create the party first, or correct the party id.',
        details: { partyId },
      })
    }
    return row
  }

  async roles(partyId: string): Promise<PartyRole[]> {
    const rows = await this.table('party_role').select().where('party_id', '=', partyId).execute()
    return rows.map((row) => row.role as PartyRole).sort()
  }

  async addRole(partyId: string, role: PartyRole): Promise<void> {
    await insertToleratingUnique(this.executor, this.runtime.dialect, async () => {
      await this.table('party_role').insert({ party_id: partyId, role })
    })
  }

  async withRoles(row: PartyRow): Promise<Party> {
    return rowToParty(row, await this.roles(row.id))
  }

  /** Parties ordered by display name, optionally only those with a role, one page at a time. */
  async list(filter: { role?: PartyRole; limit: number; offset: number }): Promise<Party[]> {
    let query = this.db
      .selectFrom('party')
      .selectAll()
      .where('tenant_id', '=', this.tenantId)
      .orderBy('display_name', 'asc')
      .orderBy('id', 'asc')
      .limit(filter.limit)
      .offset(filter.offset)
    const role = filter.role
    if (role !== undefined) {
      query = query.where('id', 'in', (eb) =>
        eb
          .selectFrom('party_role')
          .select('party_id')
          .where('tenant_id', '=', this.tenantId)
          .where('role', '=', role),
      )
    }
    const parties = await query.execute()
    if (parties.length === 0) return []
    const roleRows = await this.table('party_role')
      .select()
      .where(
        'party_id',
        'in',
        parties.map((row) => row.id),
      )
      .execute()
    const rolesByParty = new Map<string, PartyRole[]>()
    for (const row of roleRows) {
      const list = rolesByParty.get(row.party_id) ?? []
      list.push(row.role as PartyRole)
      rolesByParty.set(row.party_id, list)
    }
    return parties.map((row) => rowToParty(row, (rolesByParty.get(row.id) ?? []).sort()))
  }

  async addresses(partyId: string): Promise<Address[]> {
    const rows = await this.table('party_address')
      .select()
      .where('party_id', '=', partyId)
      .orderBy('id')
      .execute()
    return rows.map(rowToAddress)
  }

  async contacts(partyId: string): Promise<Contact[]> {
    const rows = await this.table('party_contact')
      .select()
      .where('party_id', '=', partyId)
      .orderBy('id')
      .execute()
    return rows.map(rowToContact)
  }
}
