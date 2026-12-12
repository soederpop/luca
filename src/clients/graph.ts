import { z } from 'zod'
import { Client } from '../client-base.js'
import { RestClient, RestClientEventsSchema } from './rest.js'
import type { ClientState } from '../client-base.js'
import {
  GraphClientOptionsSchema, GraphClientEventsSchema,
} from '../schemas/base.js'

export type GraphClientOptions = z.infer<typeof GraphClientOptionsSchema>

declare module '../client' {
  interface AvailableClients {
    graph: typeof GraphClient
  }
}

/**
 * GraphQL client that wraps RestClient with convenience methods for executing
 * queries and mutations. Automatically handles the GraphQL request envelope
 * (query/variables/operationName) and unwraps responses, extracting the `data`
 * field and emitting events for GraphQL-level errors.
 *
 * @example
 * ```typescript
 * const gql = container.client('graph', { baseURL: 'https://api.example.com' })
 * const data = await gql.query(`{ users { id name } }`)
 * await gql.mutate(`mutation($name: String!) { createUser(name: $name) { id } }`, { name: 'Alice' })
 * ```
 */
export class GraphClient<
  T extends ClientState = ClientState,
  K extends GraphClientOptions = GraphClientOptions
> extends RestClient<T, K> {
  static override shortcut = "clients.graph" as const
  static override stability = 'stable' as const
  static override category = 'networking' as const
  static override optionsSchema = GraphClientOptionsSchema
  // rest request/response events plus the graph ones
  static override eventsSchema = RestClientEventsSchema.extend(GraphClientEventsSchema.shape)
  static { Client.register(this, 'graph') }

  /** The GraphQL endpoint path. Defaults to '/graphql'. */
  get endpoint() {
    return (this.options as GraphClientOptions).endpoint || '/graphql'
  }

  /**
   * Execute a GraphQL query and return the unwrapped data.
   * @param query - The GraphQL query string
   * @param variables - Optional variables for the query
   * @param operationName - Optional operation name when the query contains multiple operations
   * @returns The `data` object of the GraphQL response, already unwrapped. A GraphQL-level error does not throw: it emits `graphqlError` and the data comes back with null fields. An HTTP failure (4xx/5xx, server down) always THROWS an Error with `status` and `data`, whatever `throwOnError` says
   * @example
   * ```typescript
   * // (no-run) needs a GraphQL server. Requests go to baseURL + '/graphql' (the `endpoint` option changes the path)
   * const gql = container.client('graph', { baseURL: 'https://api.example.com' })
   * gql.on('graphqlError', (errors) => console.error(errors[0].message))
   *
   * const data = await gql.query('{ bikes { id model } }')
   * console.log(data.bikes) // [{ id: '1', model: 'Roadster' }]  (no `.data` wrapper)
   *
   * // Variables are the second argument
   * const one = await gql.query('query($id: ID!) { bike(id: $id) { model } }', { id: '1' })
   *
   * try {
   *   await gql.query('{ bikes { id } }')
   * } catch (error) {
   *   console.error(error.status, error.data) // 500 { error: '...' }
   * }
   * ```
   */
  async query<R = any>(query: string, variables?: Record<string, any>, operationName?: string): Promise<R> {
    return this.execute<R>(query, variables, operationName)
  }

  /**
   * Execute a GraphQL mutation and return the unwrapped data.
   * Semantically identical to query() but named for clarity when performing mutations.
   * @param mutation - The GraphQL mutation string
   * @param variables - Optional variables for the mutation
   * @param operationName - Optional operation name when the mutation contains multiple operations
   * @returns The `data` object of the GraphQL response, already unwrapped
   * @example
   * ```typescript
   * // (no-run) needs a GraphQL server
   * const gql = container.client('graph', { baseURL: 'https://api.example.com' })
   * const data = await gql.mutate(
   *   'mutation($model: String!) { createBike(model: $model) { id model } }',
   *   { model: 'Tourer' },
   * )
   * console.log(data.createBike) // { id: '7', model: 'Tourer' }
   * ```
   */
  async mutate<R = any>(mutation: string, variables?: Record<string, any>, operationName?: string): Promise<R> {
    return this.execute<R>(mutation, variables, operationName)
  }

  /**
   * Execute a GraphQL operation, unwrap the response, and handle errors.
   * Posts to the configured endpoint with the standard GraphQL envelope.
   * HTTP-level failures (connection refused, 4xx/5xx) THROW an Error carrying
   * `status` and `data` — a transport failure has no meaningful `data` to
   * unwrap. If a successful response contains GraphQL-level errors, emits
   * both 'graphqlError' and 'failure' events before returning the data.
   */
  private async execute<R = any>(query: string, variables?: Record<string, any>, operationName?: string): Promise<R> {
    const body: Record<string, any> = { query }
    if (variables) body.variables = variables
    if (operationName) body.operationName = operationName

    const response = await this.post(this.endpoint, body, { throwOnError: true })

    if (response?.errors?.length) {
      this.emit('graphqlError', response.errors)
      this.emit('failure', response.errors)
    }

    return response?.data as R
  }
}

export default GraphClient
