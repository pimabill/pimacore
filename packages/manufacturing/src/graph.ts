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
    // What one micro-unit of an item needs of each raw component, as exact fractions. An item
    // is worked out once, however many times it is used, so deep recipes stay fast.
    const perUnit = new Map<string, ReadonlyMap<string, Fraction>>()
    const work = async (
      recipe: Recipe,
      path: readonly string[],
    ): Promise<ReadonlyMap<string, Fraction>> => {
      const sums = new Map<string, Fraction>()
      const addTo = (component: string, amount: Fraction) => {
        const sum = sums.get(component)
        sums.set(component, sum === undefined ? amount : add(sum, amount))
      }
      for (const edge of recipe.edges) {
        // line × (100 + scrap) ÷ 100 ÷ output, all in integers; nothing is rounded here.
        const line = fraction(
          edge.baseMicro * (PERCENT + edge.scrapMicro),
          recipe.outputMicro * PERCENT,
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
          addTo(edge.itemId, line)
          continue
        }
        let below = perUnit.get(edge.itemId)
        if (below === undefined) {
          below = await work(child, [...path, edge.itemId])
          perUnit.set(edge.itemId, below)
        }
        for (const [component, amount] of below) addTo(component, multiply(amount, line))
      }
      return sums
    }
    const raw = await work(top, [itemId])
    const components = [...raw.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([component, per]) => ({
        itemId: component,
        quantity: fromMicro(ceilDiv(quantityMicro * per.n, per.d)),
      }))
    return { bomId: top.bomId, components }
  }
}

/** Up to the next millionth: never plan less than the recipe needs. */
function ceilDiv(n: bigint, d: bigint): bigint {
  return (n + d - 1n) / d
}

/**
 * What a recipe's own lines need of each component for `quantityMicro` of its
 * output, one level deep: sub-assemblies stay as they are, to be taken from
 * stock. Each component is rounded up to the next millionth once, at the end.
 */
export function directNeeds(recipe: DirectRecipe, quantityMicro: bigint): Map<string, bigint> {
  const sums = new Map<string, Fraction>()
  for (const line of recipe.lines) {
    const need = fraction(
      quantityMicro * line.baseMicro * (PERCENT + line.scrapMicro),
      recipe.outputMicro * PERCENT,
    )
    const sum = sums.get(line.itemId)
    sums.set(line.itemId, sum === undefined ? need : add(sum, need))
  }
  return new Map([...sums].map(([itemId, sum]) => [itemId, ceilDiv(sum.n, sum.d)]))
}

export interface DirectRecipe {
  readonly outputMicro: bigint
  readonly lines: readonly { itemId: string; baseMicro: bigint; scrapMicro: bigint }[]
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

function multiply(a: Fraction, b: Fraction): Fraction {
  return fraction(a.n * b.n, a.d * b.d)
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
