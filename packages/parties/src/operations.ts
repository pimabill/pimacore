import {
  defineCommand,
  defineQuery,
  invalidInput,
  newId,
  type PublicOperations,
  s,
} from '@pimacore/core'
import { toNullableString } from '@pimacore/storage'
import {
  PartiesStore,
  type PartyAddressRow,
  type PartyContactRow,
  type PartyRow,
  rowToAddress,
  rowToContact,
  rowToParty,
} from './store'
import type { Address, Contact, Party, PartyDetails, PartyRole } from './types'

export const PARTY_KINDS = ['person', 'organisation'] as const
export const PARTY_ROLES = ['customer', 'supplier', 'employee', 'other'] as const

const role = s.enum(PARTY_ROLES)
const optionalText = (max: number) => s.string({ max }).nullable().optional()
const blankToNull = (value: string | null | undefined): string | null =>
  value === undefined || value === null || value.length === 0 ? null : value

export const createParty = defineCommand({
  name: 'parties.party.create',
  permission: 'parties.write',
  description: 'Create a person or organisation with one or more roles.',
  input: s.object({
    kind: s.enum(PARTY_KINDS),
    displayName: s.string({ min: 1, max: 255 }),
    legalName: optionalText(255),
    taxId: optionalText(64),
    roles: s.array(role),
  }),
  async handler(cx, input): Promise<Party> {
    const roles = [...new Set(input.roles)].sort()
    const store = await PartiesStore.open(cx.runtime, cx.ctx)
    const now = cx.runtime.clock.now()
    const row: PartyRow = {
      tenant_id: store.tenantId,
      id: newId(now.getTime()),
      kind: input.kind,
      display_name: input.displayName,
      legal_name: blankToNull(input.legalName),
      tax_id: blankToNull(input.taxId),
      created_at: now.toISOString(),
    }
    await store.table('party').insert(row)
    for (const value of roles) await store.addRole(row.id, value)
    cx.audit({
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
    cx.emit({
      type: 'party.created',
      payload: { partyId: row.id, kind: row.kind, displayName: row.display_name, roles },
      aggregateType: 'party',
      aggregateId: row.id,
    })
    return rowToParty(row, roles)
  },
})

export const updateParty = defineCommand({
  name: 'parties.party.update',
  permission: 'parties.write',
  description: "Change a party's display name, legal name or tax id. Omitted fields are kept.",
  input: s.object({
    partyId: s.id(),
    displayName: s.string({ min: 1, max: 255 }).optional(),
    legalName: optionalText(255),
    taxId: optionalText(64),
  }),
  async handler(cx, input): Promise<Party> {
    const store = await PartiesStore.open(cx.runtime, cx.ctx)
    const before = await store.party(input.partyId)
    const after: PartyRow = {
      ...before,
      display_name: input.displayName ?? before.display_name,
      legal_name: input.legalName === undefined ? before.legal_name : blankToNull(input.legalName),
      tax_id: input.taxId === undefined ? before.tax_id : blankToNull(input.taxId),
    }
    const changes: Record<string, { from: unknown; to: unknown }> = {}
    for (const key of ['display_name', 'legal_name', 'tax_id'] as const) {
      const from = toNullableString(before[key])
      if (from !== after[key]) changes[key] = { from, to: after[key] }
    }
    if (Object.keys(changes).length === 0) {
      cx.unchanged('no field differs')
      return store.withRoles(before)
    }
    await store
      .table('party')
      .update()
      .set({
        display_name: after.display_name,
        legal_name: after.legal_name,
        tax_id: after.tax_id,
      })
      .where('id', '=', before.id)
      .execute()
    cx.audit({ action: 'party.updated', entityType: 'party', entityId: before.id, changes })
    cx.emit({
      type: 'party.updated',
      payload: { partyId: before.id, fields: Object.keys(changes) },
      aggregateType: 'party',
      aggregateId: before.id,
    })
    return store.withRoles(after)
  },
})

export const addPartyRole = defineCommand({
  name: 'parties.role.add',
  permission: 'parties.write',
  description: 'Give a party another role, e.g. make a customer a supplier too.',
  input: s.object({ partyId: s.id(), role }),
  async handler(cx, input): Promise<Party> {
    const store = await PartiesStore.open(cx.runtime, cx.ctx)
    const row = await store.party(input.partyId)
    const before = await store.roles(input.partyId)
    if (before.includes(input.role)) {
      cx.unchanged('role already held')
      return rowToParty(row, before)
    }
    await store.addRole(input.partyId, input.role)
    const after = [...before, input.role].sort() as PartyRole[]
    cx.audit({
      action: 'party.updated',
      entityType: 'party',
      entityId: input.partyId,
      changes: { roles: { from: before.join(','), to: after.join(',') } },
    })
    cx.emit({
      type: 'party.updated',
      payload: { partyId: input.partyId, fields: ['roles'], roles: after },
      aggregateType: 'party',
      aggregateId: input.partyId,
    })
    return rowToParty(row, after)
  },
})

export const addPartyAddress = defineCommand({
  name: 'parties.address.add',
  permission: 'parties.write',
  description: 'Add a billing, shipping or other address to a party.',
  input: s.object({
    partyId: s.id(),
    kind: s.enum(['billing', 'shipping', 'other']),
    line1: s.string({ min: 1, max: 255 }),
    line2: optionalText(255),
    city: s.string({ min: 1, max: 128 }),
    region: optionalText(128),
    postalCode: optionalText(32),
    country: s.string({ min: 2, max: 64 }),
  }),
  async handler(cx, input): Promise<Address> {
    const store = await PartiesStore.open(cx.runtime, cx.ctx)
    await store.party(input.partyId)
    const row: PartyAddressRow = {
      tenant_id: store.tenantId,
      id: newId(cx.runtime.clock.now().getTime()),
      party_id: input.partyId,
      kind: input.kind,
      line1: input.line1,
      line2: blankToNull(input.line2),
      city: input.city,
      region: blankToNull(input.region),
      postal_code: blankToNull(input.postalCode),
      country: input.country,
    }
    await store.table('party_address').insert(row)
    cx.audit({
      action: 'party.address.added',
      entityType: 'party_address',
      entityId: row.id,
      changes: {
        party_id: { from: null, to: input.partyId },
        kind: { from: null, to: row.kind },
        city: { from: null, to: row.city },
        country: { from: null, to: row.country },
      },
    })
    cx.emit({
      type: 'party.updated',
      payload: { partyId: input.partyId, fields: ['addresses'], addressId: row.id },
      aggregateType: 'party',
      aggregateId: input.partyId,
    })
    return rowToAddress(row)
  },
})

export const addPartyContact = defineCommand({
  name: 'parties.contact.add',
  permission: 'parties.write',
  description: 'Add an email, phone or other contact to a party.',
  input: s.object({
    partyId: s.id(),
    kind: s.enum(['email', 'phone', 'other']),
    value: s.string({ min: 1, max: 255 }),
    label: optionalText(64),
  }),
  async handler(cx, input): Promise<Contact> {
    if (input.kind === 'email' && !/^[^@\s]+@[^@\s]+$/.test(input.value)) {
      throw invalidInput(`Contact ${input.value} is not an email address.`, { value: input.value })
    }
    const store = await PartiesStore.open(cx.runtime, cx.ctx)
    await store.party(input.partyId)
    const row: PartyContactRow = {
      tenant_id: store.tenantId,
      id: newId(cx.runtime.clock.now().getTime()),
      party_id: input.partyId,
      kind: input.kind,
      value: input.value,
      label: blankToNull(input.label),
    }
    await store.table('party_contact').insert(row)
    cx.audit({
      action: 'party.contact.added',
      entityType: 'party_contact',
      entityId: row.id,
      changes: {
        party_id: { from: null, to: input.partyId },
        kind: { from: null, to: row.kind },
        value: { from: null, to: row.value },
      },
    })
    cx.emit({
      type: 'party.updated',
      payload: { partyId: input.partyId, fields: ['contacts'], contactId: row.id },
      aggregateType: 'party',
      aggregateId: input.partyId,
    })
    return rowToContact(row)
  },
})

export const getParty = defineQuery({
  name: 'parties.party.get',
  permission: 'parties.read',
  description: 'Read a party with its roles, addresses and contacts.',
  input: s.object({ partyId: s.id() }),
  async handler(cx, input): Promise<PartyDetails> {
    const store = await PartiesStore.open(cx.runtime, cx.ctx)
    const party = await store.withRoles(await store.party(input.partyId))
    return {
      ...party,
      addresses: await store.addresses(input.partyId),
      contacts: await store.contacts(input.partyId),
    }
  },
})

export const listParties = defineQuery({
  name: 'parties.party.list',
  permission: 'parties.read',
  description: 'List parties by display name, optionally only those with a role.',
  input: s.object({
    role: role.optional(),
    limit: s.integer({ min: 1, max: 1000 }).optional(),
    offset: s.integer({ min: 0 }).optional(),
  }),
  async handler(cx, input): Promise<Party[]> {
    const store = await PartiesStore.open(cx.runtime, cx.ctx)
    return store.list({
      ...(input.role === undefined ? {} : { role: input.role }),
      limit: input.limit ?? 100,
      offset: input.offset ?? 0,
    })
  },
})

export const partiesCommands = [
  createParty,
  updateParty,
  addPartyRole,
  addPartyAddress,
  addPartyContact,
] as const
export const partyNames = defineQuery({
  name: 'parties.party.names',
  permission: 'parties.read',
  internal: true,
  description: 'Display names of the given parties, keyed by id. Unknown ids are left out.',
  input: s.object({ partyIds: s.array(s.id(), { max: 10_000 }) }),
  async handler(cx, input): Promise<Record<string, string>> {
    if (input.partyIds.length === 0) return {}
    const store = await PartiesStore.open(cx.runtime, cx.ctx)
    const rows = await store
      .table('party')
      .select()
      .where('id', 'in', [...new Set(input.partyIds)])
      .execute()
    return Object.fromEntries(rows.map((row) => [row.id, row.display_name]))
  },
})

export const partiesQueries = [getParty, listParties, partyNames] as const

/** The parties module's public operations by name, with their input and result types, for typed clients. */
export type PartiesOperations = PublicOperations<
  (typeof partiesCommands)[number] | (typeof partiesQueries)[number]
>
