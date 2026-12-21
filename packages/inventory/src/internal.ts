import { type CommandContext, type Money, token } from '@pimacore/core'
import type { Move, QuantityLine, StockItem } from './types'

/** The stock a module's own record took out of a location. Like `IssueInput`, with where it came from. */
export interface SourcedIssue {
  readonly locationId: string
  readonly lines: readonly QuantityLine[]
  /** The account debited for the stock's cost. */
  readonly debitAccountId: string
  /** The record that caused the move, such as `{ type: 'production_order', id }`. */
  readonly source: { readonly type: string; readonly id: string }
  readonly occurredOn?: string
  readonly reference?: string
  readonly idempotencyKey: string
}

/** Stock a module's own record put into a location, at a stated total value. */
export interface SourcedReceipt {
  readonly locationId: string
  readonly lines: readonly {
    readonly itemId: string
    /** In the item's base unit. */
    readonly quantity: string
    /** The value of the whole line, not per unit. */
    readonly value: Money
    readonly lot?: string
    readonly expiresOn?: string
  }[]
  /** The account credited for the stock's value. */
  readonly creditAccountId: string
  readonly source: { readonly type: string; readonly id: string }
  readonly occurredOn?: string
  readonly reference?: string
  readonly idempotencyKey: string
}

/** A lot's expiry, for modules that carry it from one item to another. */
export interface LotExpiry {
  readonly lotId: string
  readonly itemId: string
  readonly expiresOn: string | null
}

/**
 * What other modules may call from inside their own command. The same issue,
 * receipt and reversal as the public commands, recorded against the caller's
 * record, with no second permission check: the caller authorized its own
 * public operation. The moves are audited and emitted as part of the caller's command.
 */
export interface InventoryInternal {
  issue(cx: CommandContext, input: SourcedIssue): Promise<Move>
  receive(cx: CommandContext, input: SourcedReceipt): Promise<Move>
  /** Undo a move. The reversal keeps the move's source. Idempotent on `idempotencyKey`. */
  reverse(
    cx: CommandContext,
    moveId: string,
    input: { reason: string; occurredOn?: string; idempotencyKey: string },
  ): Promise<Move>
  items(cx: CommandContext, itemIds: readonly string[]): Promise<StockItem[]>
  lotExpiries(cx: CommandContext, lotIds: readonly string[]): Promise<LotExpiry[]>
}

export const inventoryApi = token<InventoryInternal>('inventory')
