import { describe, expect, it } from 'vitest'
import { auditCtx, boot } from './boot'

describe('audit service on sqlite', () => {
  it('appends sequenced events, anchors them and verifies', async () => {
    const booted = await boot()
    const { erp } = booted
    const ctx = auditCtx('t_main')

    const first = await erp.audit.record(ctx, {
      action: 'doc.created',
      entityType: 'document',
      entityId: 'd1',
      changes: { status: { from: null, to: 'draft' } },
    })
    const second = await erp.audit.record(ctx, {
      action: 'doc.posted',
      entityType: 'document',
      entityId: 'd1',
      changes: { status: { from: 'draft', to: 'posted' } },
    })
    expect(first.seq).toBe(1)
    expect(second.seq).toBe(2)
    expect(second.hash).toMatch(/^[0-9a-f]{64}$/)

    const timeline = await erp.audit.timeline(ctx, 'document', 'd1')
    expect(timeline.map((e) => e.seq)).toEqual([1, 2])

    const anchor = await erp.audit.anchor(ctx)
    expect(anchor?.fromSeq).toBe(1)
    expect(anchor?.toSeq).toBe(2)

    expect(await erp.audit.verify(ctx)).toEqual({ valid: true })

    const partitions = await erp.audit.partitions(ctx)
    expect(partitions).toHaveLength(1)
    expect(partitions[0]?.eventCount).toBe(2n)
  })

  it('detects a tampered event and a deleted event', async () => {
    const booted = await boot()
    const { erp, rawDb } = booted
    const ctx = auditCtx('t_tamper')

    for (let i = 0; i < 3; i += 1) {
      await erp.audit.record(ctx, {
        action: 'doc.updated',
        entityType: 'document',
        entityId: 'd9',
        changes: { amount: { from: i, to: i + 1 } },
      })
    }
    await erp.audit.anchor(ctx)

    await rawDb
      .updateTable('audit_event')
      .set({ changes: '{"amount":{"from":99,"to":100}}' })
      .where('tenant_id', '=', 't_tamper')
      .where('seq', '=', 2n)
      .execute()
    const tampered = await erp.audit.verify(ctx)
    expect(tampered.valid).toBe(false)
    expect(tampered.brokenAt).toBe(2)

    await rawDb
      .updateTable('audit_event')
      .set({ changes: '{"amount":{"from":1,"to":2}}' })
      .where('tenant_id', '=', 't_tamper')
      .where('seq', '=', 2n)
      .execute()
    await rawDb
      .deleteFrom('audit_event')
      .where('tenant_id', '=', 't_tamper')
      .where('seq', '=', 2n)
      .execute()
    const deleted = await erp.audit.verify(ctx)
    expect(deleted.valid).toBe(false)
    expect(deleted.brokenAt).toBe(2)
  })

  it('isolates tenants: one tenant cannot see or break another', async () => {
    const booted = await boot()
    const { erp } = booted
    const alice = auditCtx('t_alice')
    const bob = auditCtx('t_bob')

    await erp.audit.record(alice, {
      action: 'doc.created',
      entityType: 'document',
      entityId: 'shared-id',
      changes: {},
    })
    expect(await erp.audit.timeline(bob, 'document', 'shared-id')).toEqual([])
    expect(await erp.audit.verify(bob)).toEqual({ valid: true })
    expect((await erp.audit.exportEvents(alice)).length).toBe(1)
  })

  it('chained mode links prev_hash and detects a broken link', async () => {
    const booted = await boot({ audit: { mode: 'chained' } })
    const { erp, rawDb } = booted
    const ctx = auditCtx('t_chain')

    const first = await erp.audit.record(ctx, {
      action: 'a.one',
      entityType: 'thing',
      entityId: 'x',
      changes: {},
    })
    const second = await erp.audit.record(ctx, {
      action: 'a.two',
      entityType: 'thing',
      entityId: 'x',
      changes: {},
    })
    expect(first.prevHash).toBeNull()
    expect(second.prevHash).toBe(first.hash)
    expect(await erp.audit.verify(ctx)).toEqual({ valid: true })

    await rawDb
      .updateTable('audit_event')
      .set({ prev_hash: 'deadbeef' })
      .where('tenant_id', '=', 't_chain')
      .where('seq', '=', 2n)
      .execute()
    const broken = await erp.audit.verify(ctx)
    expect(broken.valid).toBe(false)
    expect(broken.brokenAt).toBe(2)
  })

  it('auto-anchors every N events and applies the redact hook before hashing', async () => {
    const booted = await boot({
      audit: {
        anchorEvery: 2,
        redact: (changes) => {
          const out = { ...changes }
          if ('secret' in out) out.secret = { from: null, to: '[redacted]' }
          return out
        },
      },
    })
    const { erp } = booted
    const ctx = auditCtx('t_auto')

    await erp.audit.record(ctx, {
      action: 'a.one',
      entityType: 'thing',
      entityId: 'x',
      changes: { secret: { from: null, to: 'hunter2' } },
    })
    const second = await erp.audit.record(ctx, {
      action: 'a.two',
      entityType: 'thing',
      entityId: 'x',
      changes: {},
    })
    expect(second.changes).toEqual({})
    const exported = await erp.audit.exportEvents(ctx)
    expect(exported[0]?.changes.secret?.to).toBe('[redacted]')
    expect(await erp.audit.verify(ctx)).toEqual({ valid: true })
    // Auto-anchor at seq 2 covered 1-2, so a manual anchor finds nothing new.
    expect(await erp.audit.anchor(ctx)).toBeNull()
  })

  it('refuses timeline/export without permission', async () => {
    const booted = await boot()
    const { erp } = booted
    const noPerms = auditCtx('t_none', [])
    await expect(erp.audit.timeline(noPerms, 'document', 'd1')).rejects.toThrowError(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    )
    await expect(erp.audit.exportEvents(noPerms)).rejects.toThrowError(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    )
  })
})
