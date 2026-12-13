import { describe, expect, it } from 'vitest'
import { boot, fieldsCtx } from './boot'

describe('fields service on sqlite', () => {
  it('round-trips typed values, bigints included', async () => {
    const booted = await boot()
    const { erp } = booted
    const ctx = fieldsCtx('t_fields')

    await erp.fields.defineField(ctx, {
      entityType: 'party',
      key: 'credit_limit',
      label: 'Credit limit',
      type: 'number',
    })
    await erp.fields.defineField(ctx, {
      entityType: 'party',
      key: 'region',
      label: 'Region',
      type: 'enum',
      options: ['north', 'south'],
    })
    await erp.fields.defineField(ctx, {
      entityType: 'party',
      key: 'active_member',
      label: 'Active member',
      type: 'boolean',
    })
    await erp.fields.defineField(ctx, {
      entityType: 'party',
      key: 'joined_on',
      label: 'Joined on',
      type: 'date',
      required: true,
    })

    const stored = await erp.fields.setValues(ctx, 'party', 'p1', {
      credit_limit: 9_007_199_254_740_993n,
      region: 'north',
      active_member: true,
      joined_on: '2026-01-15',
    })
    expect(stored.credit_limit).toBe(9_007_199_254_740_993n)
    expect(stored.region).toBe('north')
    expect(stored.active_member).toBe(true)

    const read = await erp.fields.getValues(ctx, 'party', 'p1')
    expect(read).toEqual(stored)

    // Clearing writes a delete of the row, visible as a null diff.
    const cleared = await erp.fields.setValues(ctx, 'party', 'p1', { region: null })
    expect(cleared.region).toBeUndefined()
  })

  it('validates before writing: bad values leave no row and no audit event', async () => {
    const booted = await boot()
    const { erp } = booted
    const ctx = fieldsCtx('t_validate')

    await erp.fields.defineField(ctx, {
      entityType: 'party',
      key: 'region',
      label: 'Region',
      type: 'enum',
      options: ['north', 'south'],
    })
    await erp.fields.defineField(ctx, {
      entityType: 'party',
      key: 'joined_on',
      label: 'Joined on',
      type: 'date',
      required: true,
    })

    await expect(
      erp.fields.setValues(ctx, 'party', 'p2', { region: 'east', joined_on: '2026-01-15' }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
    await expect(
      erp.fields.setValues(ctx, 'party', 'p2', { joined_on: '2026-02-30' }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
    await expect(erp.fields.setValues(ctx, 'party', 'p2', { nope: 1 })).rejects.toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )

    expect(await erp.fields.getValues(ctx, 'party', 'p2')).toEqual({})

    const timeline = await erp.audit.timeline(ctx, 'party', 'p2')
    expect(timeline).toEqual([])
  })

  it('rejects ledger tables, duplicate keys and missing required values', async () => {
    const booted = await boot()
    const { erp } = booted
    const ctx = fieldsCtx('t_guard')

    await expect(
      erp.fields.defineField(ctx, {
        entityType: 'ledger_journal',
        key: 'x',
        label: 'X',
        type: 'text',
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))

    await erp.fields.defineField(ctx, {
      entityType: 'party',
      key: 'code_name',
      label: 'Code name',
      type: 'text',
      required: true,
    })
    await expect(
      erp.fields.defineField(ctx, {
        entityType: 'party',
        key: 'code_name',
        label: 'Again',
        type: 'text',
      }),
    ).rejects.toThrowError(expect.objectContaining({ code: 'CONFLICT' }))

    await expect(erp.fields.setValues(ctx, 'party', 'p3', {})).rejects.toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    )
  })

  it('audits value changes on the entity timeline', async () => {
    const booted = await boot()
    const { erp } = booted
    const ctx = fieldsCtx('t_audited')

    await erp.fields.defineField(ctx, {
      entityType: 'party',
      key: 'region',
      label: 'Region',
      type: 'text',
    })
    await erp.fields.setValues(ctx, 'party', 'p9', { region: 'north' })
    await erp.fields.setValues(ctx, 'party', 'p9', { region: 'south' })

    const timeline = await erp.audit.timeline(ctx, 'party', 'p9')
    expect(timeline.map((e) => e.action)).toEqual(['field.values.changed', 'field.values.changed'])
    expect(timeline[1]?.changes.region).toEqual({ from: 'north', to: 'south' })
    expect(await erp.audit.verify(ctx)).toEqual({ valid: true })
  })

  it('isolates tenants', async () => {
    const booted = await boot()
    const { erp } = booted
    const a = fieldsCtx('t_iso_a')
    const b = fieldsCtx('t_iso_b')

    await erp.fields.defineField(a, {
      entityType: 'party',
      key: 'region',
      label: 'Region',
      type: 'text',
    })
    await erp.fields.setValues(a, 'party', 'p1', { region: 'north' })
    expect(await erp.fields.listDefinitions(b, 'party')).toEqual([])
    expect(await erp.fields.getValues(b, 'party', 'p1')).toEqual({})
  })
})
