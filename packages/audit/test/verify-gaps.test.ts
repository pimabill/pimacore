import { describe, expect, it } from 'vitest'
import { auditCtx, boot } from './boot'

describe('audit verify detects removed rows', () => {
  async function seeded(count: number) {
    const booted = await boot()
    const ctx = auditCtx('t_gaps')
    for (let i = 0; i < count; i += 1) {
      await booted.erp.audit.append(ctx, {
        action: 'doc.updated',
        entityType: 'document',
        entityId: 'd1',
        changes: { amount: { from: i, to: i + 1 } },
      })
    }
    return { ...booted, ctx }
  }

  it('detects deletion of the newest, unanchored events', async () => {
    const s = await seeded(5)
    await s.erp.audit.anchor(s.ctx, 2)
    await s.rawDb
      .deleteFrom('audit_event')
      .where('tenant_id', '=', 't_gaps')
      .where('seq', '>=', 4n)
      .execute()
    expect(await s.erp.audit.verify(s.ctx)).toMatchObject({ valid: false, brokenAt: 4 })
  })

  it('detects deletion of the oldest events', async () => {
    const s = await seeded(4)
    await s.rawDb
      .deleteFrom('audit_event')
      .where('tenant_id', '=', 't_gaps')
      .where('seq', '<=', 2n)
      .execute()
    expect(await s.erp.audit.verify(s.ctx)).toMatchObject({ valid: false, brokenAt: 1 })
  })

  it('detects a dropped anchor between surviving anchors', async () => {
    const s = await seeded(6)
    await s.erp.audit.anchor(s.ctx, 2)
    await s.erp.audit.anchor(s.ctx, 4)
    await s.erp.audit.anchor(s.ctx, 6)
    await s.rawDb
      .deleteFrom('audit_anchor')
      .where('tenant_id', '=', 't_gaps')
      .where('from_seq', '=', 3n)
      .execute()
    expect(await s.erp.audit.verify(s.ctx)).toMatchObject({ valid: false, brokenAt: 3 })
  })

  it('still verifies an intact trail and a sub-range', async () => {
    const s = await seeded(5)
    await s.erp.audit.anchor(s.ctx, 3)
    expect(await s.erp.audit.verify(s.ctx)).toEqual({ valid: true })
    expect(await s.erp.audit.verify(s.ctx, { from: 2, to: 4 })).toEqual({ valid: true })
  })
})
