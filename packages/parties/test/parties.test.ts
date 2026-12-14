import { describe, expect, it } from 'vitest'
import { bootParties, partiesCtx } from './boot'

describe('parties service', () => {
  it('creates a party with deduped roles and reads it back', async () => {
    const booted = await bootParties()
    expect(booted).not.toBeNull()
    const { parties, erp } = booted
    const ctx = partiesCtx()

    const party = await parties.create(ctx, {
      kind: 'organisation',
      displayName: 'Acme Ltd',
      legalName: 'Acme Limited',
      taxId: 'TIN-1',
      roles: ['customer', 'customer', 'supplier'],
    })
    expect(party.displayName).toBe('Acme Ltd')
    expect(party.roles).toEqual(['customer', 'supplier'])
    expect(party.legalName).toBe('Acme Limited')

    const fetched = await parties.get(ctx, party.id)
    expect(fetched).toEqual({ ...party, addresses: [], contacts: [] })
    expect(await erp.audit.verify(ctx)).toMatchObject({ valid: true })
  })

  it('addRole is idempotent, audits once, and tenants stay isolated', async () => {
    const booted = await bootParties()
    expect(booted).not.toBeNull()
    const { parties, erp } = booted
    const ctx = partiesCtx()
    const party = await parties.create(ctx, {
      kind: 'person',
      displayName: 'Jose',
      roles: ['customer'],
    })
    const withRole = await parties.addRole(ctx, party.id, 'employee')
    expect(withRole.roles).toEqual(['customer', 'employee'])
    const again = await parties.addRole(ctx, party.id, 'employee')
    expect(again.roles).toEqual(['customer', 'employee'])

    const events = await erp.audit.timeline(ctx, 'party', party.id)
    expect(events.filter((e) => e.action === 'party.updated')).toHaveLength(1)

    await expect(parties.get(partiesCtx('t_other'), party.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await expect(parties.get(ctx, 'missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('stores addresses and contacts against an existing party only', async () => {
    const booted = await bootParties()
    expect(booted).not.toBeNull()
    const { parties } = booted
    const ctx = partiesCtx()
    const party = await parties.create(ctx, {
      kind: 'organisation',
      displayName: 'Buyer',
      roles: ['customer'],
    })
    const address = await parties.addAddress(ctx, party.id, {
      kind: 'billing',
      line1: '1 Main St',
      line2: null,
      city: 'Kampala',
      region: null,
      postalCode: '00256',
      country: 'UG',
    })
    expect(address.partyId).toBe(party.id)
    expect(address.city).toBe('Kampala')
    const contact = await parties.addContact(ctx, party.id, {
      kind: 'email',
      value: 'a@b.example',
      label: 'Accounts',
    })
    expect(contact.value).toBe('a@b.example')
    await expect(
      parties.addContact(ctx, 'missing', { kind: 'email', value: 'x@y.z', label: null }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('adds an address and a contact with only the fields they require', async () => {
    const booted = await bootParties()
    expect(booted).not.toBeNull()
    const { parties } = booted
    const ctx = partiesCtx()
    const party = await parties.create(ctx, {
      kind: 'person',
      displayName: 'Grace Atim',
      roles: ['customer'],
    })
    const address = await parties.addAddress(ctx, party.id, {
      kind: 'billing',
      line1: 'Plot 9, Kisaasi Road',
      city: 'Kampala',
      country: 'UG',
    })
    expect([address.line2, address.region, address.postalCode]).toEqual([null, null, null])
    const contact = await parties.addContact(ctx, party.id, {
      kind: 'phone',
      value: '+256 701 552 964',
    })
    expect(contact.label).toBeNull()
  })

  it('rejects invalid kinds, roles and missing permissions', async () => {
    const booted = await bootParties()
    expect(booted).not.toBeNull()
    const { parties } = booted
    const ctx = partiesCtx()
    await expect(
      parties.create(ctx, {
        kind: 'company' as never,
        displayName: 'X',
        roles: [],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      parties.create(ctx, { kind: 'person', displayName: '  ', roles: [] }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      parties.create(partiesCtx('t_conf', []), {
        kind: 'person',
        displayName: 'X',
        roles: [],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})
