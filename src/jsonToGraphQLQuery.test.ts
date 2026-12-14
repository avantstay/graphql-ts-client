import { extractPersistedVariables, jsonToGraphQLQuery } from './jsonToGraphQLQuery'

describe('jsonToGraphQLQuery', () => {
  it('use args without mutating', () => {
    const jsonQuery = {
      __args: {
        foo: 'Bar',
      },

      something: true,
    }

    const originalArgs = JSON.stringify(jsonQuery)

    const response = jsonToGraphQLQuery({
      kind: 'query',
      queryName: 'testing',
      jsonQuery,
      typesTree: {
        Query: {
          get testing(): any {
            return {
              __args: {
                foo: 'UUID!',
              },
            }
          },
        },
      },
    })

    expect(response.query).toBe('query testing($foo: UUID!) { testing(foo:$foo) { something } }')
    expect(originalArgs).toBe(JSON.stringify(jsonQuery))
  })

  it('variables are correctly named', () => {
    const jsonQuery = {
      __args: {
        foo: 'Bar',
      },
      something: true,
      another: {
        __args: {
          foo: 'Lorem ipsum',
          bar: 'Dolor sit amet',
        },
        zeta: true,
      },
    }

    const response = jsonToGraphQLQuery({
      kind: 'query',
      queryName: 'testing',
      jsonQuery,
      typesTree: {
        Query: {
          get testing(): any {
            return {
              __args: {
                foo: 'UUID!',
              },
              something: 'Boolean!',
              another: {
                __args: {
                  foo: 'String!',
                  bar: 'String!',
                },
                zeta: 'Int!',
              },
            }
          },
        },
      },
    })

    expect(response.variables).toEqual({
      foo_0: 'Bar',
      foo_1: 'Lorem ipsum',
      bar: 'Dolor sit amet',
    })
  })

  describe('persisted mode', () => {
    const typesTree = {
      Query: {
        get testing(): any {
          return {
            __args: {
              id: 'UUID!',
              filter: 'String',
              sortBy: 'SortBy',
            },
            something: 'Boolean!',
            another: {
              __args: {
                id: 'UUID!',
                includeArchived: 'Boolean',
              },
              zeta: 'Int!',
              alpha: 'String!',
            },
          }
        },
      },
    }

    it('sorts fields and arguments canonically and keeps variable slots when optional args are undefined', () => {
      const buildTime = jsonToGraphQLQuery({
        kind: 'query',
        queryName: 'testing',
        jsonQuery: {
          something: true,
          __args: { id: undefined, filter: undefined },
          another: {
            __args: { includeArchived: undefined, id: undefined },
            zeta: true,
            alpha: true,
          },
        },
        typesTree,
        persisted: true,
      })

      expect(buildTime.query).toBe(
        'query testing($filter: String, $id_0: UUID!, $id_1: UUID!, $includeArchived: Boolean) { testing(filter:$filter,id:$id_0) { another(id:$id_1,includeArchived:$includeArchived) { alpha zeta } something } }'
      )
      expect(buildTime.variables).toEqual({})

      const runtimeInput = {
        __args: { id: 'root-1', filter: undefined },
        another: {
          __args: { id: 'child-2', includeArchived: true },
          alpha: true,
          zeta: true,
        },
        something: true,
      }
      const snapshot = JSON.stringify(runtimeInput)
      const runtimeVars = extractPersistedVariables({
        kind: 'query',
        queryName: 'testing',
        jsonQuery: runtimeInput,
        typesTree,
      })

      expect(runtimeVars).toEqual({ id_0: 'root-1', id_1: 'child-2', includeArchived: true })
      expect(JSON.stringify(runtimeInput)).toBe(snapshot)
    })

    it('declares all schema args for paths listed in allArgsPaths', () => {
      const buildTime = jsonToGraphQLQuery({
        kind: 'query',
        queryName: 'testing',
        jsonQuery: {
          __args: {},
          something: true,
          another: { __args: { id: undefined }, alpha: true },
        },
        typesTree,
        persisted: true,
        allArgsPaths: [''],
      })

      expect(buildTime.query).toBe(
        'query testing($filter: String, $id_0: UUID!, $id_1: UUID!, $sortBy: SortBy) { testing(filter:$filter,id:$id_0,sortBy:$sortBy) { another(id:$id_1) { alpha } something } }'
      )

      // Runtime caller only provides `id` on root (omitting `filter` and `sortBy`), yet variable numbering matches.
      const runtimeVars = extractPersistedVariables({
        kind: 'query',
        queryName: 'testing',
        jsonQuery: {
          __args: { id: 'root-1' },
          something: true,
          another: { __args: { id: 'child-2' }, alpha: true },
        },
        typesTree,
        allArgsPaths: [''],
      })
      expect(runtimeVars).toEqual({ id_0: 'root-1', id_1: 'child-2' })

      // Even if dynamic `__args` is undefined at runtime, nested variable numbering remains aligned.
      const missingRootArgsVars = extractPersistedVariables({
        kind: 'query',
        queryName: 'testing',
        jsonQuery: {
          __args: undefined,
          something: true,
          another: { __args: { id: 'child-2' }, alpha: true },
        },
        typesTree,
        allArgsPaths: [''],
      })
      expect(missingRootArgsVars).toEqual({ id_1: 'child-2' })
    })

    it('preserves string values beginning with @@VAR@@ without dropping variable slots', () => {
      const vars = extractPersistedVariables({
        kind: 'query',
        queryName: 'testing',
        jsonQuery: {
          __args: { id: '@@VAR@@literal' },
          another: { __args: { id: 'child' }, alpha: true },
        },
        typesTree,
      })
      expect(vars).toEqual({ id_0: '@@VAR@@literal', id_1: 'child' })
    })

    it('avoids collisions between generated suffixes and real argument names', () => {
      const collidingTree = {
        Query: {
          get testing(): any {
            return {
              __args: { id: 'UUID!', id_0: 'String!' },
              another: { __args: { id: 'UUID!' }, alpha: 'String!' },
            }
          },
        },
      }
      const result = jsonToGraphQLQuery({
        kind: 'query',
        queryName: 'testing',
        jsonQuery: {
          __args: { id: 'root-id', id_0: 'real-id-0' },
          another: { __args: { id: 'nested-id' }, alpha: true },
        },
        typesTree: collidingTree,
        persisted: true,
      })
      expect(result.query).toBe(
        'query testing($id_1: UUID!, $id_2: UUID!, $id_0: String!) { testing(id:$id_1,id_0:$id_0) { another(id:$id_2) { alpha } } }'
      )
      expect(result.variables).toEqual({ id_0: 'real-id-0', id_1: 'root-id', id_2: 'nested-id' })
    })

    it('handles the same selection object reused under two sibling fields', () => {
      const siblingTree = {
        Query: {
          get testing(): any {
            return {
              first: { __args: { id: 'UUID!' }, alpha: 'String!' },
              second: { __args: { id: 'UUID!' }, alpha: 'String!' },
            }
          },
        },
      }
      const shared = { __args: { id: 'same-val' }, alpha: true }
      const result = jsonToGraphQLQuery({
        kind: 'query',
        queryName: 'testing',
        jsonQuery: { first: shared, second: shared },
        typesTree: siblingTree,
        persisted: true,
      })
      expect(result.query).toBe(
        'query testing($id_0: UUID!, $id_1: UUID!) { testing { first(id:$id_0) { alpha } second(id:$id_1) { alpha } } }'
      )
      expect(result.variables).toEqual({ id_0: 'same-val', id_1: 'same-val' })
    })

    it('snapshots mutable object and array values synchronously', () => {
      const ids = ['first']
      const vars = extractPersistedVariables({
        kind: 'query',
        queryName: 'testing',
        jsonQuery: { __args: { id: ids }, something: true },
        typesTree,
      })
      ids[0] = 'second'
      expect(vars).toEqual({ id: ['first'] })
    })

    it('ignores inherited Object.prototype properties when expanding allArgsPaths', () => {
      const protoTree = {
        Query: {
          get testing(): any {
            return {
              __args: { id: 'UUID!', toString: 'String', constructor: 'String' },
              something: 'Boolean!',
            }
          },
        },
      }
      const vars = extractPersistedVariables({
        kind: 'query',
        queryName: 'testing',
        jsonQuery: { __args: { id: 'u1' }, something: true },
        typesTree: protoTree,
        allArgsPaths: [''],
      })
      expect(vars).toEqual({ id: 'u1' })
    })
  })
})
