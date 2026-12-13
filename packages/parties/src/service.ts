import {
  assertPermission,
  type Ctx,
  defineModule,
  ErpError,
  invalidInput,
  knownErrorCodes,
  type ModuleManifest,
  type ModuleRuntime,
  newId,
  type SqlExecutor,
} from '@pimacore/core'
import {
  engineForKind,
  insertToleratingUnique,
  type Kysely,
  kyselyFor,
  scopedTable,
  tableMigrations,
  toNullableString,
} from '@pimacore/storage'
import { partiesTables } from './schema'

export type PartyKind = 'person' | 'organisation'
export type PartyRole = 'customer' | 'supplier' | 'employee' | 'other'

/** One party, many roles. A customer and a supplier can be the same company. */
export interface Party {
  readonly id: string
  readonly tenantId: string
  readonly kind: PartyKind
  readonly displayName: string
  readonly legalName: string | null
  readonly taxId: string | null
  readonly roles: readonly PartyRole[]
  readonly createdAt: string
}

export interface Address {
  readonly id: string
  readonly partyId: string
  readonly kind: 'billing' | 'shipping' | 'other'
  readonly line1: string
  readonly line2: string | null
  readonly city: string
  readonly region: string | null
  readonly postalCode: string | null
  readonly country: string
}

export interface Contact {
  readonly id: string
  readonly partyId: string
  readonly kind: 'email' | 'phone' | 'other'
  readonly value: string
  readonly label: string | null
}

export interface CreatePartyInput {
  readonly kind: PartyKind
  readonly displayName: string
  readonly legalName?: string | null
  readonly taxId?: string | null
  readonly roles: readonly PartyRole[]
}

export interface PartyService {
  create(ctx: Ctx, input: CreatePartyInput): Promise<Party>
  get(ctx: Ctx, partyId: string): Promise<Party>
  addRole(ctx: Ctx, partyId: string, role: PartyRole): Promise<Party>
  addAddress(ctx: Ctx, partyId: string, input: Omit<Address, 'id' | 'partyId'>): Promise<Address>
  addContact(ctx: Ctx, partyId: string, input: Omit<Contact, 'id' | 'partyId'>): Promise<Contact>
}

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

const KINDS: readonly PartyKind[] = ['person', 'organisation']
const ROLES: readonly PartyRole[] = ['customer', 'supplier', 'employee', 'other']
const ADDRESS_KINDS: readonly Address['kind'][] = ['billing', 'shipping', 'other']
const CONTACT_KINDS: readonly Contact['kind'][] = ['email', 'phone', 'other']

function assertRole(role: string): asserts role is PartyRole {
  if (!ROLES.includes(role as PartyRole)) {
    throw invalidInput(`Party role must be one of ${ROLES.join(', ')}.`, { role })
  }
}

function dedupeRoles(roles: readonly PartyRole[]): PartyRole[] {
  const out: PartyRole[] = []
  for (const role of roles) {
    assertRole(role)
    if (!out.includes(role)) out.push(role)
  }
  return out
}

export function createPartiesService(runtime: ModuleRuntime): PartyService {
  const engine = engineForKind(runtime.dialect)

  const dbOf = async (
    ctx: Ctx,
  ): Promise<{ db: Kysely<PartiesDatabase>; tenantId: string; executor: SqlExecutor }> => {
    const scoped = await runtime.resolveDb(ctx)
    return {
      db: kyselyFor<PartiesDatabase>(scoped, engine),
      tenantId: scoped.tenantId,
      executor: scoped.executor,
    }
  }

  async function loadParty(
    db: Kysely<PartiesDatabase>,
    tenantId: string,
    partyId: string,
  ): Promise<PartyRow> {
    const row = await scopedTable(db, tenantId, 'party')
      .select()
      .where('id', '=', partyId)
      .executeTakeFirst()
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

  async function rolesOf(
    db: Kysely<PartiesDatabase>,
    tenantId: string,
    partyId: string,
  ): Promise<PartyRole[]> {
    const rows = await scopedTable(db, tenantId, 'party_role')
      .select()
      .where('party_id', '=', partyId)
      .execute()
    return rows.map((row) => row.role as PartyRole).sort()
  }

  function rowToParty(row: PartyRow, roles: readonly PartyRole[]): Party {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      kind: row.kind as PartyKind,
      displayName: row.display_name,
      legalName: toNullableString(row.legal_name),
      taxId: toNullableString(row.tax_id),
      roles,
      createdAt: row.created_at,
    }
  }

  async function partyWithRoles(
    db: Kysely<PartiesDatabase>,
    tenantId: string,
    row: PartyRow,
  ): Promise<Party> {
    return rowToParty(row, await rolesOf(db, tenantId, row.id))
  }

  return {
    async create(ctx: Ctx, input: CreatePartyInput): Promise<Party> {
      assertPermission(ctx, 'parties.write')
      if (!KINDS.includes(input.kind)) {
        throw invalidInput(`Party kind must be one of ${KINDS.join(', ')}.`, { kind: input.kind })
      }
      if (input.displayName.trim().length === 0) {
        throw invalidInput('A party needs a non-empty display name.')
      }
      const roles = dedupeRoles(input.roles ?? [])
      const { db, tenantId, executor } = await dbOf(ctx)
      const row: PartyRow = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        kind: input.kind,
        display_name: input.displayName.trim(),
        legal_name: input.legalName?.trim() ? input.legalName.trim() : null,
        tax_id: input.taxId?.trim() ? input.taxId.trim() : null,
        created_at: runtime.clock.now().toISOString(),
      }
      await scopedTable(db, tenantId, 'party').insert(row)
      for (const role of roles) {
        await insertToleratingUnique(executor, runtime.dialect, async () => {
          await scopedTable(db, tenantId, 'party_role').insert({ party_id: row.id, role })
        })
      }
      await runtime.audit(ctx, {
        action: 'party.created',
        entityType: 'party',
        entityId: row.id,
        changes: {
          kind: { from: null, to: row.kind },
          display_name: { from: null, to: row.display_name },
          legal_name: { from: null, to: row.legal_name },
          tax_id: { from: null, to: row.tax_id },
          roles: { from: null, to: roles.join(',') },
        },
      })
      await runtime.outbox(ctx, {
        type: 'party.created',
        payload: { partyId: row.id, kind: row.kind, displayName: row.display_name, roles },
        aggregateType: 'party',
        aggregateId: row.id,
      })
      return rowToParty(row, [...roles].sort())
    },

    async get(ctx: Ctx, partyId: string): Promise<Party> {
      assertPermission(ctx, 'parties.read')
      const { db, tenantId } = await dbOf(ctx)
      return partyWithRoles(db, tenantId, await loadParty(db, tenantId, partyId))
    },

    async addRole(ctx: Ctx, partyId: string, role: PartyRole): Promise<Party> {
      assertPermission(ctx, 'parties.write')
      assertRole(role)
      const { db, tenantId, executor } = await dbOf(ctx)
      const row = await loadParty(db, tenantId, partyId)
      const before = await rolesOf(db, tenantId, partyId)
      if (before.includes(role)) return rowToParty(row, before)
      await insertToleratingUnique(executor, runtime.dialect, async () => {
        await scopedTable(db, tenantId, 'party_role').insert({ party_id: partyId, role })
      })
      const after = await rolesOf(db, tenantId, partyId)
      await runtime.audit(ctx, {
        action: 'party.updated',
        entityType: 'party',
        entityId: partyId,
        changes: { roles: { from: before.join(','), to: after.join(',') } },
      })
      await runtime.outbox(ctx, {
        type: 'party.updated',
        payload: { partyId, roles: after },
        aggregateType: 'party',
        aggregateId: partyId,
      })
      return rowToParty(row, after)
    },

    async addAddress(
      ctx: Ctx,
      partyId: string,
      input: Omit<Address, 'id' | 'partyId'>,
    ): Promise<Address> {
      assertPermission(ctx, 'parties.write')
      if (!ADDRESS_KINDS.includes(input.kind)) {
        throw invalidInput(`Address kind must be one of ${ADDRESS_KINDS.join(', ')}.`, {
          kind: input.kind,
        })
      }
      if (
        input.line1.trim().length === 0 ||
        input.city.trim().length === 0 ||
        input.country.trim().length === 0
      ) {
        throw invalidInput('An address needs line1, city and country.')
      }
      const { db, tenantId } = await dbOf(ctx)
      await loadParty(db, tenantId, partyId)
      const row: PartyAddressRow = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        party_id: partyId,
        kind: input.kind,
        line1: input.line1.trim(),
        line2: input.line2?.trim() ? input.line2.trim() : null,
        city: input.city.trim(),
        region: input.region?.trim() ? input.region.trim() : null,
        postal_code: input.postalCode?.trim() ? input.postalCode.trim() : null,
        country: input.country.trim(),
      }
      await scopedTable(db, tenantId, 'party_address').insert(row)
      await runtime.audit(ctx, {
        action: 'party.updated',
        entityType: 'party_address',
        entityId: row.id,
        changes: {
          party_id: { from: null, to: partyId },
          kind: { from: null, to: row.kind },
          city: { from: null, to: row.city },
          country: { from: null, to: row.country },
        },
      })
      return {
        id: row.id,
        partyId,
        kind: row.kind as Address['kind'],
        line1: row.line1,
        line2: toNullableString(row.line2),
        city: row.city,
        region: toNullableString(row.region),
        postalCode: toNullableString(row.postal_code),
        country: row.country,
      }
    },

    async addContact(
      ctx: Ctx,
      partyId: string,
      input: Omit<Contact, 'id' | 'partyId'>,
    ): Promise<Contact> {
      assertPermission(ctx, 'parties.write')
      if (!CONTACT_KINDS.includes(input.kind)) {
        throw invalidInput(`Contact kind must be one of ${CONTACT_KINDS.join(', ')}.`, {
          kind: input.kind,
        })
      }
      if (input.value.trim().length === 0) {
        throw invalidInput('A contact needs a non-empty value.')
      }
      const { db, tenantId } = await dbOf(ctx)
      await loadParty(db, tenantId, partyId)
      const row: PartyContactRow = {
        tenant_id: tenantId,
        id: newId(runtime.clock.now().getTime()),
        party_id: partyId,
        kind: input.kind,
        value: input.value.trim(),
        label: input.label?.trim() ? input.label.trim() : null,
      }
      await scopedTable(db, tenantId, 'party_contact').insert(row)
      await runtime.audit(ctx, {
        action: 'party.updated',
        entityType: 'party_contact',
        entityId: row.id,
        changes: {
          party_id: { from: null, to: partyId },
          kind: { from: null, to: row.kind },
          value: { from: null, to: row.value },
        },
      })
      return {
        id: row.id,
        partyId,
        kind: row.kind as Contact['kind'],
        value: row.value,
        label: toNullableString(row.label),
      }
    },
  }
}

export function parties(): ModuleManifest<{
  parties: (runtime: ModuleRuntime) => PartyService
}> {
  return defineModule({
    id: 'parties',
    version: '0.1.0',
    tables: partiesTables.map((def) => ({ name: def.name, tenantScoped: def.tenantScoped })),
    migrations: partiesTables.flatMap((def) => tableMigrations(def)),
    services: { parties: createPartiesService },
    emits: ['party.created', 'party.updated'],
    listensTo: [],
    permissions: ['parties.read', 'parties.write'],
  })
}
