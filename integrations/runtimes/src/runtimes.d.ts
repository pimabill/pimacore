// The little of each runtime's API the entry points use.
declare module 'bun:sqlite' {
  export class Database {
    constructor(filename: string, options?: { safeIntegers?: boolean })
    prepare(sql: string): {
      all(...params: unknown[]): unknown[]
      run(...params: unknown[]): { changes: number | bigint }
    }
  }
}
declare const Bun: { readonly version: string }
declare const Deno: { readonly version: { readonly deno: string } }
