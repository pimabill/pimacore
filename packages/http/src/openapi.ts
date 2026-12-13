import type { ErpDescription, OperationDescription } from '@pimacore/core'

/** Extra fields merged into the generated OpenAPI document. */
export interface OpenApiOptions {
  readonly title?: string
  readonly version?: string
  readonly description?: string
  /** For example `[{ url: 'https://api.example.com/erp' }]`. */
  readonly servers?: readonly { readonly url: string; readonly description?: string }[]
  /** OpenAPI security schemes, applied to every operation. */
  readonly securitySchemes?: Readonly<Record<string, unknown>>
}

const errorSchema = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'retryable'],
      properties: {
        code: { type: 'string', description: 'Stable machine code, e.g. APPROVAL_REQUIRED.' },
        message: { type: 'string' },
        fix: { type: 'string', description: 'What to do about it.' },
        retryable: {
          type: 'boolean',
          description: 'True when retrying the whole request is correct.',
        },
        details: { type: 'object', additionalProperties: true },
      },
    },
  },
} as const

const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
})

/** `documents.document.post` → `documentsDocumentPost`. */
export function operationId(name: string): string {
  return name
    .split(/[._]/)
    .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('')
}

/**
 * An OpenAPI 3.1 document for the given operations: one `POST /{name}`
 * per operation, its request body the operation's input schema, and the
 * shared error shape. Responses are untyped JSON: operations declare
 * their input, not yet their output.
 */
export function buildOpenApi(
  description: ErpDescription,
  operations: readonly OperationDescription[],
  options: OpenApiOptions = {},
): Record<string, unknown> {
  const security = Object.keys(options.securitySchemes ?? {}).map((name) => ({ [name]: [] }))
  const paths: Record<string, unknown> = {}
  for (const op of operations) {
    paths[`/${op.name}`] = {
      post: {
        operationId: operationId(op.name),
        summary: op.description,
        description: `${op.kind === 'command' ? 'Command' : 'Query'} in the ${op.module} module. Requires the \`${op.permission}\` permission.`,
        tags: [op.module],
        'x-pimacore-kind': op.kind,
        'x-pimacore-permission': op.permission,
        requestBody: { required: true, content: { 'application/json': { schema: op.input } } },
        responses: {
          '200': {
            description: 'The operation result.',
            content: { 'application/json': { schema: {} } },
          },
          '400': errorResponse('The input failed validation; error.details.path names the field.'),
          '401': errorResponse('The request could not be authenticated.'),
          '403': errorResponse('The caller lacks the permission.'),
          '404': errorResponse('A referenced record does not exist.'),
          '409': errorResponse(
            'Not allowed in the record’s current state, or a concurrent change won.',
          ),
          '422': errorResponse('A business rule refused the operation, e.g. a closed period.'),
        },
        ...(security.length > 0 ? { security } : {}),
      },
    }
  }
  return {
    openapi: '3.1.0',
    info: {
      title: options.title ?? 'pimacore API',
      version: options.version ?? '0.1.0',
      ...(options.description === undefined ? {} : { description: options.description }),
    },
    ...(options.servers === undefined ? {} : { servers: options.servers }),
    tags: description.modules
      .filter((module) => operations.some((op) => op.module === module.id))
      .map((module) => ({ name: module.id })),
    paths,
    components: {
      schemas: { Error: errorSchema },
      ...(options.securitySchemes === undefined
        ? {}
        : { securitySchemes: options.securitySchemes }),
    },
  }
}
