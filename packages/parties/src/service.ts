import {
  type Ctx,
  defineModule,
  type ModuleManifest,
  type ModuleRuntime,
  provide,
  token,
} from '@pimacore/core'
import { tableMigrations } from '@pimacore/storage'
import {
  addPartyAddress,
  addPartyContact,
  addPartyRole,
  createParty,
  getParty,
  listParties,
  partiesCommands,
  partiesQueries,
  partyNames,
  updateParty,
} from './operations'
import { partiesTables } from './schema'
import type {
  Address,
  AddressInput,
  Contact,
  ContactInput,
  CreatePartyInput,
  Party,
  PartyDetails,
  PartyRole,
  UpdatePartyInput,
} from './types'

/** Customers, suppliers and employees. Every method runs a command or query. */
export interface PartyService {
  create(ctx: Ctx, input: CreatePartyInput): Promise<Party>
  update(ctx: Ctx, partyId: string, input: UpdatePartyInput): Promise<Party>
  get(ctx: Ctx, partyId: string): Promise<PartyDetails>
  list(ctx: Ctx, filter?: { role?: PartyRole; limit?: number; offset?: number }): Promise<Party[]>
  addRole(ctx: Ctx, partyId: string, role: PartyRole): Promise<Party>
  addAddress(ctx: Ctx, partyId: string, input: AddressInput): Promise<Address>
  addContact(ctx: Ctx, partyId: string, input: ContactInput): Promise<Contact>
}

/** What other modules may call: reads that the caller's own operation already authorized. */
export interface PartiesInternal {
  get(ctx: Ctx, partyId: string): Promise<PartyDetails>
  /** Display names keyed by id, in one query. Unknown ids are left out. */
  names(ctx: Ctx, partyIds: readonly string[]): Promise<Record<string, string>>
}

export const partiesApi = token<PartiesInternal>('parties')

export function createPartiesService(runtime: ModuleRuntime): PartyService {
  return {
    create: (ctx, input) => runtime.run(createParty, ctx, input),
    update: (ctx, partyId, input) => runtime.run(updateParty, ctx, { partyId, ...input }),
    get: (ctx, partyId) => runtime.run(getParty, ctx, { partyId }),
    list: (ctx, filter = {}) => runtime.run(listParties, ctx, filter),
    addRole: (ctx, partyId, role) => runtime.run(addPartyRole, ctx, { partyId, role }),
    addAddress: (ctx, partyId, input) => runtime.run(addPartyAddress, ctx, { partyId, ...input }),
    addContact: (ctx, partyId, input) => runtime.run(addPartyContact, ctx, { partyId, ...input }),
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
    provides: [
      provide(partiesApi, (runtime) => ({
        get: (ctx, partyId) => runtime.runInternal(getParty, ctx, { partyId }),
        names: (ctx, partyIds) => runtime.runInternal(partyNames, ctx, { partyIds: [...partyIds] }),
      })),
    ],
    commands: partiesCommands,
    queries: partiesQueries,
    emits: ['party.created', 'party.updated'],
    listensTo: [],
    permissions: ['parties.read', 'parties.write'],
  })
}
