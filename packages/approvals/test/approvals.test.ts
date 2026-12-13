import { Money } from '@pimacore/core'
import { describe, expect, it } from 'vitest'
import { approvalsCtx, bootApprovals } from './boot'

describe('approvals service', () => {
  it('defaults to one approver with no rule', async () => {
    const booted = await bootApprovals()
    expect(booted).not.toBeNull()
    const { approvals } = booted
    const requester = approvalsCtx('u_req')
    const checker = approvalsCtx('u_chk')
    const req = await approvals.request(requester, 'document', 'doc-1')
    expect(req.status).toBe('pending')
    const decided = await approvals.decide(checker, req.id, 'approve')
    expect(decided.status).toBe('approved')
    expect(decided.decisions).toHaveLength(1)
    expect(await approvals.findForEntity(requester, 'document', 'doc-1')).toMatchObject({
      id: req.id,
      status: 'approved',
    })
    expect(await approvals.findForEntity(requester, 'document', 'nope')).toBeNull()
  })

  it('enforces maker-checker: requester cannot decide, approvers distinct', async () => {
    const booted = await bootApprovals()
    expect(booted).not.toBeNull()
    const { approvals } = booted
    const requester = approvalsCtx('u_req')
    const checker = approvalsCtx('u_chk')
    await approvals.createRule(requester, {
      entityType: 'document',
      threshold: null,
      approverCount: 2,
      roles: [],
    })
    const req = await approvals.request(requester, 'document', 'doc-2')
    await expect(approvals.decide(requester, req.id, 'approve')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    const first = await approvals.decide(checker, req.id, 'approve')
    expect(first.status).toBe('pending')
    await expect(approvals.decide(checker, req.id, 'approve')).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    const second = await approvals.decide(approvalsCtx('u_chk2'), req.id, 'approve')
    expect(second.status).toBe('approved')
    await expect(approvals.decide(approvalsCtx('u_chk3'), req.id, 'approve')).rejects.toMatchObject(
      {
        code: 'CONFLICT',
      },
    )
  })

  it('rejects immediately on a reject decision', async () => {
    const booted = await bootApprovals()
    expect(booted).not.toBeNull()
    const { approvals } = booted
    const req = await approvals.request(approvalsCtx('u_req'), 'document', 'doc-3')
    const decided = await approvals.decide(approvalsCtx('u_chk'), req.id, 'reject', 'too big')
    expect(decided.status).toBe('rejected')
    expect(decided.decisions[0]?.note).toBe('too big')
  })

  it('auto-approves below threshold in matching currency only', async () => {
    const booted = await bootApprovals()
    expect(booted).not.toBeNull()
    const { approvals } = booted
    const requester = approvalsCtx('u_req')
    await approvals.createRule(requester, {
      entityType: 'invoice',
      threshold: Money.of(10000n, 'USD'),
      approverCount: 1,
      roles: [],
    })
    const small = await approvals.request(requester, 'invoice', 'inv-small', Money.of(5000n, 'USD'))
    expect(small.status).toBe('approved')
    const at = await approvals.request(requester, 'invoice', 'inv-at', Money.of(10000n, 'USD'))
    expect(at.status).toBe('pending')
    const wrongCurrency = await approvals.request(
      requester,
      'invoice',
      'inv-eur',
      Money.of(5000n, 'EUR'),
    )
    expect(wrongCurrency.status).toBe('pending')
  })

  it('requires a rule role permission to decide, any-of', async () => {
    const booted = await bootApprovals()
    expect(booted).not.toBeNull()
    const { approvals } = booted
    const requester = approvalsCtx('u_req')
    await approvals.createRule(requester, {
      entityType: 'payment',
      threshold: null,
      approverCount: 1,
      roles: ['finance.approve', 'cfo.approve'],
    })
    const req = await approvals.request(requester, 'payment', 'pay-1')
    await expect(approvals.decide(approvalsCtx('u_chk'), req.id, 'approve')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    const cfo = approvalsCtx('u_cfo', ['approvals.decide', 'cfo.approve'])
    expect((await approvals.decide(cfo, req.id, 'approve')).status).toBe('approved')
  })

  it('blocks a second pending request for the same entity, allows after decision', async () => {
    const booted = await bootApprovals()
    expect(booted).not.toBeNull()
    const { approvals } = booted
    const requester = approvalsCtx('u_req')
    const req = await approvals.request(requester, 'document', 'doc-9')
    await expect(approvals.request(requester, 'document', 'doc-9')).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    await approvals.decide(approvalsCtx('u_chk'), req.id, 'reject')
    const resubmitted = await approvals.request(requester, 'document', 'doc-9')
    expect(resubmitted.status).toBe('pending')
    expect(resubmitted.id).not.toBe(req.id)
  })

  it('cancels a pending request, lists by status, and keeps owner-only operations internal', async () => {
    const { approvals, erp } = await bootApprovals()
    const requester = approvalsCtx('u_req')
    const pending = await approvals.request(requester, 'expense', 'exp-1')
    const other = await approvals.request(requester, 'expense', 'exp-2')
    const cancelled = await approvals.cancel(requester, pending.id, 'raised by mistake')
    expect(cancelled.status).toBe('cancelled')
    // Cancelling again changes nothing.
    expect((await approvals.cancel(requester, pending.id, 'again')).status).toBe('cancelled')
    await expect(
      approvals.decide(approvalsCtx('u_chk'), pending.id, 'approve'),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    expect((await approvals.list(requester, { status: 'pending' })).map((r) => r.id)).toEqual([
      other.id,
    ])
    expect(await approvals.list(requester, { entityType: 'nothing' })).toEqual([])

    const internal = erp
      .describe()
      .operations.filter((op) => op.internal === true)
      .map((op) => op.name)
    expect(internal).toEqual([
      'approvals.request.cancel_owned',
      'approvals.request.decide_owned',
      'approvals.request.open',
    ])
    await expect(
      erp.execute('approvals.request.open', requester, {
        entityType: 'expense',
        entityId: 'exp-3',
        decideVia: 'anything.goes',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('reports whether the rule in force covers an amount', async () => {
    const { approvals } = await bootApprovals()
    const ctx = approvalsCtx()
    expect(await approvals.isRequired(ctx, 'invoice', Money.of(1n, 'USD'))).toBe(false)
    await approvals.createRule(ctx, {
      entityType: 'invoice',
      threshold: Money.of(100n, 'USD'),
      approverCount: 1,
      roles: [],
    })
    expect(await approvals.isRequired(ctx, 'invoice', Money.of(99n, 'USD'))).toBe(false)
    expect(await approvals.isRequired(ctx, 'invoice', Money.of(100n, 'USD'))).toBe(true)
    expect(await approvals.isRequired(ctx, 'invoice', Money.of(1n, 'EUR'))).toBe(true)
    expect(await approvals.listRules(ctx)).toHaveLength(1)
  })
})
