import { ApolloServer } from 'apollo-server'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { generateTypescriptClient, generateTypescriptClientFromSDL } from './generateTypescriptClient'
import { startServer } from './testServer'
import { sse, startSubscriptionServer } from './testSupport/subscriptionServer'
import { RequestListenerInfo, ResponseListenerInfo } from './types'

let testServer: { server: ApolloServer; url: string }
let client: any

describe('Generated Client', () => {
  beforeAll(async () => {
    testServer = await startServer()

    const clientName = 'myApiClient'

    const { js } = await generateTypescriptClient({
      clientName,
      endpoint: `${testServer.url}graphql`,
      // For the sake of checking the generated code, we'll
      // specify an output path
      output: path.resolve(__dirname, './__testClient.ts'),
      formatGraphQL: true,
      skipCache: true,
    })

    client = eval(`${js};${clientName}`)
  })

  afterAll(async () => await testServer.server.stop())

  it('should be able to pass custom headers to a query without args', async () => {
    const books = await client.queries.booksWithoutParams({
      __headers: { 'X-Custom-Header': 'Foo' },
      title: true,
      author: true,
    })

    expect(books).toHaveLength(2)
    expect(books[0]).toHaveProperty('title')
    expect(books[0]).toHaveProperty('author')
  })

  it('should be able to make queries with optional args, not passing args obj', async () => {
    // noinspection TypeScriptValidateJSTypes
    const books = await client.queries.booksWithOptionalParams({
      title: true,
      author: true,
    })

    expect(books).toHaveLength(2)
    expect(books[0]).toHaveProperty('title')
    expect(books[0]).toHaveProperty('author')
  })

  it('should be able to make queries under an __alias', async () => {
    // noinspection TypeScriptValidateJSTypes
    const books = await client.queries.booksWithOptionalParams({
      __alias: 'helloWorld',
      title: true,
      author: true,
    })

    expect(books).toHaveLength(2)
    expect(books[0]).toHaveProperty('title')
    expect(books[0]).toHaveProperty('author')
  })

  it('fail with broken queries', async () => {
    const result = await client.queries
      .failingQuery({
        __args: {
          id: 'hello',
        },
      })
      .then(
        () => 'success',
        (err: any) => err
      )

    expect(result.constructor.name).toContain('GraphQLClientError')
    expect(result.message).toBe('Failed lorem ipsum dolor')
  })

  it('does not fail with broken queries when using raw requests', async () => {
    const result = await client.queries.failingQuery.raw({
      __args: {
        id: 'hello',
      },
    })

    expect(result.status).toBe(200)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0].message).toBe('Failed lorem ipsum dolor')
  })

  it('failing operations throw errors', async () => {
    let failed = false

    try {
      await client.queries.failingQuery({
        __args: {
          id: 'hello',
        },
      })
    } catch (err) {
      failed = true
    }

    expect(failed).toBe(true)
  })

  it('request listener is called before the request', async () => {
    let requestData: RequestListenerInfo | undefined
    client.addRequestListener((data: any) => (requestData = data))

    await client.queries.booksWithoutParams({ title: true })

    expect(requestData?.queryName).toBe('booksWithoutParams')
    expect(requestData?.query).toBeDefined()
    expect(requestData?.variables).toBeDefined()
  })

  it('header set in request listener is sent with the request', async () => {
    const axios = require('axios')
    const axiosSpy = jest.spyOn(axios, 'post')

    client.addRequestListener(async () => {
      const token = await Promise.resolve('my-fresh-token')
      client.setHeader('Authorization', `Bearer ${token}`)
    })

    await client.queries.booksWithoutParams({ title: true })

    expect(axiosSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Object),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer my-fresh-token',
        }),
      })
    )

    axiosSpy.mockRestore()
    client.setHeader('Authorization', undefined)
  })

  it('request listener is called even for failing operations', async () => {
    let requestData: RequestListenerInfo | undefined
    client.addRequestListener((data: any) => (requestData = data))

    try {
      await client.queries.failingQuery({ __args: { id: 'hello' } })
    } catch {}

    expect(requestData?.queryName).toBe('failingQuery')
  })

  it('response listener is called for failing operations', async () => {
    let responseData: ResponseListenerInfo | undefined
    client.addResponseListener((data: any) => (responseData = data))

    try {
      await client.queries.failingQuery({
        __args: {
          id: 'hello',
        },
      })
    } catch {}

    expect(responseData?.queryName).toBe('failingQuery')
    expect(responseData?.response.errors.length).toBeGreaterThan(0)
  })

  it.each([
    ['Request', 'remove'],
    ['Request', 'unsubscribe'],
    ['Response', 'remove'],
    ['Response', 'unsubscribe'],
  ])('a %s listener stops being called after %s', async (kind, detach) => {
    let callCount = 0
    const listener = () => {
      callCount++
    }

    const unsubscribe = client[`add${kind}Listener`](listener)
    await client.queries.booksWithoutParams({ title: true })
    expect(callCount).toBe(1)

    if (detach === 'remove') client[`remove${kind}Listener`](listener)
    else unsubscribe()

    await client.queries.booksWithoutParams({ title: true })
    expect(callCount).toBe(1)
  })

  it('should generate proper code from SDL', () => {
    const sdlString = `
  type Query {
    hello: String
  }
`
    // Unset GQL_CLIENT_DIST_PATH so the snapshot records the published module specifier.
    const previousDistPath = process.env.GQL_CLIENT_DIST_PATH
    delete process.env.GQL_CLIENT_DIST_PATH
    try {
      expect(
        generateTypescriptClientFromSDL(sdlString, { endpoint: 'https://sample.endpoint.com/graphl', skipCache: true })
      ).toMatchSnapshot()
    } finally {
      if (previousDistPath === undefined) delete process.env.GQL_CLIENT_DIST_PATH
      else process.env.GQL_CLIENT_DIST_PATH = previousDistPath
    }
  })
})

describe('client cache', () => {
  const sdl = 'type Query { hello: String }'
  const options = { endpoint: 'https://sample.endpoint.com/graphql', clientName: 'cached' }
  let cacheDir: string
  let previousCacheDir: string | undefined

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gql-ts-client-cache-'))
    previousCacheDir = process.env.GQL_TS_CLIENT_CACHE_DIR
    process.env.GQL_TS_CLIENT_CACHE_DIR = cacheDir
  })

  afterEach(() => {
    if (previousCacheDir === undefined) delete process.env.GQL_TS_CLIENT_CACHE_DIR
    else process.env.GQL_TS_CLIENT_CACHE_DIR = previousCacheDir
    fs.rmSync(cacheDir, { recursive: true, force: true })
  })

  const cacheEntries = () => fs.readdirSync(cacheDir).filter(name => name.startsWith('gql-ts-client__client__'))

  it('writes the generated client to GQL_TS_CLIENT_CACHE_DIR and restores it on the next run', () => {
    const generated = generateTypescriptClientFromSDL(sdl, options)
    expect(cacheEntries()).toHaveLength(1)
    expect(cacheEntries()[0]).toMatch(/\.json$/)

    const log = jest.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(generateTypescriptClientFromSDL(sdl, options)).toEqual(generated)
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Restored client (cached) from cache'))
    } finally {
      log.mockRestore()
    }
    expect(cacheEntries()).toHaveLength(1)
  })

  it('regenerates over a truncated cache entry instead of failing', () => {
    const generated = generateTypescriptClientFromSDL(sdl, options)
    const entry = path.join(cacheDir, cacheEntries()[0])
    fs.writeFileSync(entry, '{"js":"partial')

    expect(generateTypescriptClientFromSDL(sdl, options)).toEqual(generated)
    expect(JSON.parse(fs.readFileSync(entry, 'utf8'))).toEqual(generated)
    expect(fs.readdirSync(cacheDir).filter(name => name.endsWith('.tmp'))).toHaveLength(0)
  })

  it('skips the cache entirely with skipCache', () => {
    generateTypescriptClientFromSDL(sdl, { ...options, skipCache: true })
    expect(cacheEntries()).toHaveLength(0)
  })
})

describe('v13 generator output', () => {
  const sdl = `
    type Query { user(id: ID!): User! }
    type Mutation { updateUser(input: String!): User }
    type User { id: ID!, name: String, rooms: [Room!]!, tags: [String]!, photos: [Photo] }
    type Room { id: ID!, beds: Int! }
    type Photo { url: String! }
  `
  const output = generateTypescriptClientFromSDL(sdl, {
    endpoint: 'https://sample.endpoint.com/graphql',
    clientName: 'sample',
    skipCache: true,
  })

  it('declares call options and MutationEndpoint in typings', () => {
    expect(output.typings).toContain('__settledSources?: MutationSources')
    expect(output.typings).toContain(
      '/** Required by settle(): the settled results this payload was built from, or \'none\'. See @avantstay/graphql-ts-client README, "Writing with settle()". */'
    )
    expect(output.typings).toMatch(/updateUser: MutationEndpoint</)
    expect(output.typings).toMatch(/user: Endpoint</)
    expect(output.typings).toMatch(
      /import\s*{\s*IRequestListener,\s*IResponseListener,\s*Endpoint,\s*MutationEndpoint,\s*SubscriptionEndpoint,\s*MutationSources,\s*GeneratedClientOptions,?\s*}\s*from/
    )
  })

  it('emits an empty subscriptions group when the schema has no Subscription type', () => {
    expect(output.typings).toMatch(/subscriptions: {\s*}/)
    expect(output.js).toMatch(/subscriptions: {\s*}/)
  })
})

describe('subscriptions generator output', () => {
  const sdl = `
    type Query { user(id: ID!): User! }
    type Subscription { userUpdated(id: ID!): User!, tick: Int }
    type User { id: ID!, name: String }
  `
  const output = generateTypescriptClientFromSDL(sdl, {
    endpoint: 'https://sample.endpoint.com/graphql',
    clientName: 'sample',
    skipCache: true,
  })

  it('declares one SubscriptionEndpoint per subscription field, with __signal and without __retry', () => {
    expect(output.typings).toMatch(/userUpdated: SubscriptionEndpoint</)
    expect(output.typings).toMatch(/tick: SubscriptionEndpoint</)
    const userUpdatedInput = /userUpdated: SubscriptionEndpoint<([\s\S]*?)& UserSelection/.exec(output.typings)?.[1] ?? ''
    expect(userUpdatedInput).toMatch(/__signal\?: AbortSignal[\s\S]*__args: UserUpdatedArgs/)
    expect(userUpdatedInput).not.toContain('__retry')
    expect(output.typings).toMatch(/export interface UserUpdatedArgs/)
  })

  it('wires each subscription field to a subscription endpoint and the Subscription root into the types tree', () => {
    expect(output.js).toContain('userUpdated: apiEndpoint("subscription", "userUpdated")')
    expect(output.js).toMatch(/Subscription: {[\s\S]*userUpdated[\s\S]*__args: {\s*id: "ID!"/)
  })

  it('streams events through the generated client, from a server speaking the backend protocol', async () => {
    const server = await startSubscriptionServer()
    try {
      server.respondWith(() => ({
        headers: { 'content-type': sse.contentType },
        chunks: [sse.next({ data: { userUpdated: { id: 'u1', name: 'Ada' } } }), sse.heartbeat, sse.complete],
      }))
      // Loaded with its own `exports`, so the CJS bundle does not redefine the ones the eval in beforeAll filled.
      const load = new Function('require', 'exports', `${output.js};return sample`)
      const generated = load(require, {})
      generated.setUrl(server.url)

      const seen: unknown[] = []
      for await (const user of generated.subscriptions.userUpdated({ __args: { id: 'u1' }, id: true, name: true })) {
        seen.push(user)
      }

      expect(seen).toEqual([{ id: 'u1', name: 'Ada' }])
      expect(server.requests[0].body).toEqual({
        query: 'subscription userUpdated($id: ID!) { userUpdated(id:$id) { id name } }',
        variables: { id: 'u1' },
        operationName: 'userUpdated',
      })
    } finally {
      await server.stop()
    }
  })
})

describe('persisted documents generator & runtime', () => {
  const sdl = `
    enum SortOrder { ASC DESC }
    type Query { bookings(id: ID!, sortOrder: SortOrder! = DESC, filter: String): [Booking!]! }
    type Subscription { bookingUpdated(id: ID!): Booking! }
    type Booking { id: ID! }
  `
  const output = generateTypescriptClientFromSDL(sdl, {
    endpoint: 'https://sample.endpoint.com/graphql',
    clientName: 'persistedClient',
    skipCache: true,
  })

  it('strips trailing ! on non-null args with schema defaults and exports typesTree', () => {
    const modExports: Record<string, any> = {}
    new Function('require', 'exports', output.js)(require, modExports)
    expect(modExports.typesTree.Query.bookings.__args).toEqual({
      id: 'ID!',
      sortOrder: 'SortOrder',
      filter: 'String',
    })
  })

  it('preserves arguments named constructor and toString in generated typesTree and persisted calls', async () => {
    const protoOutput = generateTypescriptClientFromSDL(
      'type Query { probe(id: ID!, constructor: String, toString: String): String }',
      { endpoint: 'https://sample.endpoint.com/graphql', clientName: 'protoClient', skipCache: true }
    )
    const modExports: Record<string, any> = {}
    new Function('require', 'exports', protoOutput.js)(require, modExports)
    expect(modExports.typesTree.Query.probe.__args).toEqual({
      id: 'ID!',
      constructor: 'String',
      toString: 'String',
    })

    const sent: any[] = []
    const client = modExports.createProtoClient({
      persistedTransport: async (request: any) => {
        sent.push(request.body)
        return { status: 200, headers: {}, data: { data: { probe: 'ok' } } }
      },
    })
    await client.queries.probe({
      __documentId: 'voyage~sha~p1',
      __persistedAllArgs: [''],
      __args: { id: '1' },
    })
    await client.queries.probe({
      __documentId: 'voyage~sha~p1',
      __persistedAllArgs: [''],
      __args: { id: '2', constructor: 'custom-ctor', toString: 'custom-str' },
    })
    expect(sent[0].variables).toEqual({ id: '1' })
    expect(sent[1].variables).toEqual({ id: '2', constructor: 'custom-ctor', toString: 'custom-str' })
  })

  it('sends documentId without query for HTTP requests and SSE subscriptions', async () => {
    const modExports: Record<string, any> = {}
    new Function('require', 'exports', output.js)(require, modExports)

    const seenRequests: any[] = []
    const listenerEvents: any[] = []
    const httpClient = modExports.createPersistedClient({
      persistedTransport: async (request: any) => {
        seenRequests.push(request)
        return { status: 200, headers: {}, data: { data: { bookings: [{ id: 'b1' }] } } }
      },
    })
    httpClient.addRequestListener((info: any) => listenerEvents.push(info))

    const rows = await httpClient.queries.bookings({
      __documentId: 'voyage~sha1~hash1',
      __persistedAllArgs: [''],
      __args: { id: 'b1' },
      id: true,
    })

    expect(rows).toEqual([{ id: 'b1' }])
    expect(seenRequests[0].body).toEqual({
      documentId: 'voyage~sha1~hash1',
      variables: { id: 'b1' },
      operationName: 'bookings',
    })
    expect('query' in seenRequests[0].body).toBe(false)
    expect(listenerEvents[0]).toMatchObject({
      queryName: 'bookings',
      query: '',
      documentId: 'voyage~sha1~hash1',
      variables: { id: 'b1' },
    })

    // Legacy OperationTransport (which expects a required query string) fails loudly if given __documentId.
    const legacyClient = modExports.createPersistedClient({
      transport: async () => ({ status: 200, headers: {}, data: { data: { bookings: [] } } }),
    })
    await expect(
      legacyClient.queries.bookings({
        __documentId: 'voyage~sha1~hash1',
        __args: { id: 'b1' },
        id: true,
      })
    ).rejects.toThrow(/persistedTransport/)

    // Empty or whitespace __documentId must be rejected instead of falling back to sending full query text.
    await expect(
      legacyClient.queries.bookings({
        __documentId: '',
        __args: { id: 'b1' },
        id: true,
      })
    ).rejects.toThrow(/__documentId must be a non-empty string/)
    await expect(
      httpClient.queries.bookings({
        __documentId: '   ',
        __args: { id: 'b1' },
        id: true,
      })
    ).rejects.toThrow(/__documentId must be a non-empty string/)

    // Mutating caller-owned args after calling memo() must not corrupt in-flight persisted variables.
    const mutableFilter = { ids: ['first'] }
    const memoBodies: any[] = []
    const memoClient = modExports.createPersistedClient({
      persistedTransport: async (request: any) => {
        memoBodies.push(request.body)
        return { status: 200, headers: {}, data: { data: { bookings: [{ id: 'b1' }] } } }
      },
    })
    memoClient.addRequestListener(async () => {
      await Promise.resolve()
    })
    const pending = memoClient.queries.bookings.memo({
      __documentId: 'voyage~sha1~hash1',
      __args: { id: 'b1', filter: mutableFilter as any },
      id: true,
    })
    mutableFilter.ids[0] = 'second'
    await pending
    expect(memoBodies[0].variables).toEqual({ id: 'b1', filter: { ids: ['first'] } })

    const server = await startSubscriptionServer()
    try {
      server.respondWith(() => ({
        headers: { 'content-type': sse.contentType },
        chunks: [sse.next({ data: { bookingUpdated: { id: 'b1' } } }), sse.complete],
      }))
      const subClient = modExports.createPersistedClient({ url: server.url })
      const events: any[] = []
      for await (const event of subClient.subscriptions.bookingUpdated({
        __documentId: 'voyage~sha1~sub1',
        __args: { id: 'b1' },
        id: true,
      })) {
        events.push(event)
      }
      expect(events).toEqual([{ id: 'b1' }])
      expect(server.requests[0].body).toEqual({
        documentId: 'voyage~sha1~sub1',
        variables: { id: 'b1' },
        operationName: 'bookingUpdated',
      })
      expect('query' in server.requests[0].body).toBe(false)
    } finally {
      await server.stop()
    }
  })
})
