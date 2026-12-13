export type FieldType = 'text' | 'longtext' | 'number' | 'boolean' | 'date' | 'enum' | 'party'

export const FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

/**
 * Custom fields are the lever that lets one kernel fit a school, a clinic and
 * a SaaS. They extend business records — never ledger tables.
 */
export interface FieldDefinition {
  readonly id: string
  readonly tenantId: string
  readonly entityType: string
  readonly key: string
  readonly label: string
  readonly type: FieldType
  readonly required: boolean
  readonly options: readonly string[] | null
  readonly maxLength: number | null
  /** For `number`: decimal places. Stored as a scaled bigint, never a float. */
  readonly scale: number
  readonly position: number
}

export interface NormalisedFieldValue {
  readonly valueText: string | null
  readonly valueNumber: bigint | null
  readonly valueBool: boolean | null
  readonly valueDate: string | null
}
