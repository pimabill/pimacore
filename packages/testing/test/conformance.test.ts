import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { readVectors, runVector } from '../src/index'
import { bootSqlite, conformanceCtx } from './boot'

const vectorsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'vectors')

describe('conformance vectors on sqlite', () => {
  it('passes every vector with guards', async () => {
    const vectors = await readVectors(vectorsDir)
    expect(vectors.length).toBeGreaterThanOrEqual(4)
    for (const vector of vectors) {
      const booted = await bootSqlite(true)
      const result = await runVector(booted.erp.ledger, conformanceCtx(), vector)
      expect(result.journals).toBeGreaterThan(0)
    }
  })

  it('passes every vector without guards (guardless profile)', async () => {
    const vectors = await readVectors(vectorsDir)
    for (const vector of vectors) {
      const booted = await bootSqlite(false)
      const result = await runVector(booted.erp.ledger, conformanceCtx(), vector)
      expect(result.journals).toBeGreaterThan(0)
    }
  })
})
