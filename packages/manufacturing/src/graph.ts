import { ErpError, knownErrorCodes } from '@pimacore/core'
import { fromMicro, toMicro } from './quantity'
import type { ManufacturingStore } from './store'
import type { RawNeed } from './types'

/** The code for a bill of materials that would contain itself, directly or through sub-assemblies. */
export const BOM_CYCLE = 'BOM_CYCLE'

/** One line of an active version, in exact integers: micro base units and micro percent. */
interface Edge {
  readonly itemId: string
  readonly baseMicro: bigint
  readonly scrapMicro: bigint
}

interface Recipe {
  readonly bomId: string
  readonly outputMicro: bigint
  readonly edges: readonly Edge[]
}

const PERCENT = 100n * 10n ** 6n

/**
 * The active bills of materials as a graph, read as needed. With `lock`, reads
 * are locking reads, for writers that hold the graph lock.
 */
export class BomGraph {
  private readonly cache = new Map<string, Recipe | null>()

  constructor(
    private readonly store: ManufacturingStore,
    private readonly lock: boolean,
  ) {}

  async recipe(itemId: string): Promise<Recipe | undefined> {
    const known = this.cache.get(itemId)
    if (known !== undefined) return known ?? undefined
    const bom = await this.store.activeBom(itemId, this.lock)
    if (bom === undefined) {
      this.cache.set(itemId, null)
      return undefined
    }
    const lines = await this.store.lines(bom.id, this.lock)
    const recipe: Recipe = {
      bomId: bom.id,
      outputMicro: toMicro(bom.output_quantity),
      edges: lines.map((line) => ({
        itemId: line.component_item_id,
        baseMicro: toMicro(line.base_quantity),
        scrapMicro: toMicro(line.scrap_percent),
      })),
    }
    this.cache.set(itemId, recipe)
    return recipe
  }

  /**
   * The path from one of `components` back to `itemId` through active
   * versions, if there is one: `itemId` would then contain itself. Checks any
   * depth. `itemId`'s own active version is not followed, as the new version
   * replaces it.
   */
  async findCycle(itemId: string, components: readonly string[]): Promise<string[] | undefined> {
    const visited = new Set<string>()
    const walk = async (current: string, path: string[]): Promise<string[] | undefined> => {
      if (current === itemId) return [...path, current]
      if (visited.has(current)) return undefined
      visited.add(current)
      const recipe = await this.recipe(current)
      if (recipe === undefined) return undefined
      for (const edge of recipe.edges) {
        const found = await walk(edge.itemId, [...path, current])
        if (found !== undefined) return found
      }
      return undefined
    }
    for (const component of components) {
      const found = await walk(component, [itemId])
      if (found !== undefined) return found
    }
    return undefined
  }

  /** The raw needs of `quantityMicro` of an item: sub-assemblies expanded, scrap applied, rounded up once per component. */
  async explode(
    itemId: string,
    quantityMicro: bigint,
  ): Promise<{ bomId: string; components: RawNeed[] } | undefined> {
    const top = await this.recipe(itemId)
    if (top === undefined) return undefined
    const totals = new Map<string, Fraction>()
    const expand = async (
      recipe: Recipe,
      need: Fraction,
      path: readonly string[],
    ): Promise<void> => {
      for (const edge of recipe.edges) {
        // need × line ÷ output × (100 + scrap) ÷ 100, all in integers; nothing is rounded here.
        const line = fraction(
          need.n * edge.baseMicro * (PERCENT + edge.scrapMicro),
          need.d * recipe.outputMicro * PERCENT,
        )
        if (path.includes(edge.itemId)) {
          throw new ErpError({
            code: BOM_CYCLE,
            message: `The active bills of materials contain a cycle: ${[...path, edge.itemId].join(' → ')}.`,
            fix: 'Activate a version that does not use its own output, directly or through sub-assemblies.',
            details: { path: [...path, edge.itemId] },
          })
        }
        const child = await this.recipe(edge.itemId)
        if (child === undefined) {
          const sum = totals.get(edge.itemId)
          totals.set(edge.itemId, sum === undefined ? line : add(sum, line))
        } else {
          await expand(child, line, [...path, edge.itemId])
        }
      }
    }
    await expand(top, fraction(quantityMicro, 1n), [itemId])
    const components = [...totals.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([component, sum]) => ({
        itemId: component,
        // Up to the next millionth: never plan less than the recipe needs.
        quantity: fromMicro((sum.n + sum.d - 1n) / sum.d),
      }))
    return { bomId: top.bomId, components }
  }
}

interface Fraction {
  readonly n: bigint
  readonly d: bigint
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a
  let y = b
  while (y !== 0n) [x, y] = [y, x % y]
  return x
}

function fraction(n: bigint, d: bigint): Fraction {
  const g = gcd(n, d)
  return g <= 1n ? { n, d } : { n: n / g, d: d / g }
}

function add(a: Fraction, b: Fraction): Fraction {
  return fraction(a.n * b.d + b.n * a.d, a.d * b.d)
}

export function cycleError(codes: readonly string[], ids: readonly string[]): ErpError {
  return new ErpError({
    code: BOM_CYCLE,
    message: `This bill of materials would contain itself: ${codes.join(' → ')}.`,
    fix: `Remove ${codes[codes.length - 2] ?? 'the component'} from the list, or give it a recipe that does not use ${codes[0] ?? 'this item'}.`,
    details: { path: [...ids] },
  })
}

export const notFoundBom = (itemId: string): ErpError =>
  new ErpError({
    code: knownErrorCodes.NOT_FOUND,
    message: `Item ${itemId} has no active bill of materials.`,
    fix: 'Create a version with manufacturing.bom.create and activate it with manufacturing.bom.activate.',
    details: { itemId },
  })
