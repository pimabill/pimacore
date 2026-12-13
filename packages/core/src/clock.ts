export interface Clock {
  now(): Date
}

export const systemClock: Clock = {
  now: () => new Date(),
}

/** Deterministic clock for tests and vectors. */
export class FixedClock implements Clock {
  #current: Date

  constructor(at: Date | string | number = 0) {
    this.#current = at instanceof Date ? new Date(at.getTime()) : new Date(at)
  }

  now(): Date {
    return new Date(this.#current.getTime())
  }

  set(at: Date | string | number): void {
    this.#current = at instanceof Date ? new Date(at.getTime()) : new Date(at)
  }

  advance(milliseconds: number): void {
    this.#current = new Date(this.#current.getTime() + milliseconds)
  }
}
