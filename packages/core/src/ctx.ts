import { ErpError, knownErrorCodes } from './errors'

export type ActorType = 'user' | 'system' | 'api_key'

export interface Actor {
  readonly id: string
  readonly type: ActorType
  readonly displayName?: string
}

/**
 * Every write in pimacore carries a tenant and an actor. There is no anonymous
 * write path: jobs and migrations use `systemActor`, which is still recorded.
 */
export interface Ctx {
  readonly tenantId: string
  readonly actor: Actor
  readonly requestId?: string
  readonly permissions?: ReadonlySet<string>
}

export const systemActor: Actor = {
  id: 'system',
  type: 'system',
  displayName: 'System',
}

/** Used by single-tenant installs, which never have to think about tenancy. */
export const DEFAULT_TENANT = 't_default'

export interface CtxInput {
  tenantId?: string
  actor: Actor
  requestId?: string
  permissions?: readonly string[]
}

export function ctx(input: CtxInput): Ctx {
  return {
    tenantId: input.tenantId ?? DEFAULT_TENANT,
    actor: input.actor,
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    ...(input.permissions === undefined ? {} : { permissions: new Set(input.permissions) }),
  }
}

export function assertPermission(context: Ctx, permission: string): void {
  if (context.permissions?.has(permission)) return
  throw new ErpError({
    code: knownErrorCodes.FORBIDDEN,
    message: `Actor ${context.actor.id} lacks ${permission} for tenant ${context.tenantId}.`,
    fix: `Grant ${permission} to the actor, or perform this action as someone who has it.`,
    details: { permission, tenantId: context.tenantId, actorId: context.actor.id },
  })
}
