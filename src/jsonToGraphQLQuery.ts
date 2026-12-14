import cloneDeep from 'lodash/cloneDeep.js'
import fromEntries from 'lodash/fromPairs.js'
import entries from 'lodash/toPairs.js'
import { OperationKind } from './types'

/** The root type of the resolution tree each operation kind starts from. */
const ROOT_TYPE_NAME: Record<OperationKind, string> = { query: 'Query', mutation: 'Mutation', subscription: 'Subscription' }

type Variable = { type: any; value: any }

/** One `__args` entry to hoist, identified by its selection path so shared objects and sentinel strings never collide. */
type VariableOccurrence = Variable & { path: string; argName: string }

export type JsonToGraphQLQueryOptions = {
  kind: OperationKind
  queryName: string
  alias?: string
  jsonQuery: any
  typesTree: any
  /**
   * Canonical persisted-document mode: traverses fields and arguments in sorted key order, preserves variable slots
   * even when optional runtime values are `undefined`, and omits `undefined` entries from the returned `variables` map.
   */
  persisted?: boolean
  /**
   * Dot-separated selection paths (`''` for the root operation, `'field'` or `'field.child'` for nested fields) whose
   * `__args` keys are dynamic at runtime (variables or spreads). At these paths, every argument in `parentType.__args`
   * is declared in sorted order so the document stays fixed regardless of which optional keys a caller provides.
   */
  allArgsPaths?: ReadonlyArray<string>
}

export type SerializedGraphQLQuery = {
  query: string
  variables: Record<string, unknown>
}

/** Renders a JSON selection into a GraphQL document, hoisting every `__args` value into an operation variable. */
export function jsonToGraphQLQuery({
  kind,
  queryName,
  alias,
  jsonQuery = {},
  typesTree,
  persisted = false,
  allArgsPaths,
}: JsonToGraphQLQueryOptions): SerializedGraphQLQuery {
  const allArgsSet = persisted && allArgsPaths?.length ? new Set(allArgsPaths) : undefined

  const occurrences = extractVariables({
    jsonQuery: { [queryName]: jsonQuery },
    parentType: typesTree[ROOT_TYPE_NAME[kind]],
    persisted,
    allArgsSet,
    path: undefined,
  })

  const { variableItems, bindingsByPath } = nameVariables(occurrences)

  const variablesQuery = Object.keys(variableItems).length
    ? `(${entries(variableItems)
        .map(([variableName, { type }]: any) => `$${variableName}: ${type}`)
        .join(', ')})`
    : ''

  const query = `${kind} ${alias || queryName}${variablesQuery} { ${alias ? `${alias}:` : ''}${queryName}${toGraphql(
    jsonQuery,
    '',
    bindingsByPath,
    persisted
  )} }`
  const variableEntries = entries(variableItems).filter(([, variable]: any) => !persisted || variable.value !== undefined)
  const variables: Record<string, unknown> = fromEntries(
    variableEntries.map(([variableName, variable]: any) => [variableName, cloneDeep(variable.value)])
  )

  return {
    query,
    variables,
  }
}

/**
 * Extracts only the GraphQL `variables` map for a persisted call, using the exact same canonical traversal and naming
 * rules as `jsonToGraphQLQuery({ ..., persisted: true })` and snapshotting caller-owned values synchronously.
 */
export function extractPersistedVariables({
  kind,
  queryName,
  jsonQuery = {},
  typesTree,
  allArgsPaths,
}: Omit<JsonToGraphQLQueryOptions, 'alias' | 'persisted'>): Record<string, unknown> {
  const allArgsSet = allArgsPaths?.length ? new Set(allArgsPaths) : undefined
  const occurrences = extractVariables({
    jsonQuery: { [queryName]: jsonQuery },
    parentType: typesTree[ROOT_TYPE_NAME[kind]],
    persisted: true,
    allArgsSet,
    path: undefined,
  })
  const { variableItems } = nameVariables(occurrences)
  return fromEntries(
    entries(variableItems)
      .filter(([, variable]: any) => variable.value !== undefined)
      .map(([variableName, variable]: any) => [variableName, cloneDeep(variable.value)])
  )
}

/**
 * Names every occurrence without colliding with other real argument names, suffixing `_0`, `_1`… when an argument
 * name repeats, and records each `(path, argName) -> $varName` binding separately from caller objects.
 */
function nameVariables(occurrences: VariableOccurrence[]): {
  variableItems: Record<string, Variable>
  bindingsByPath: Map<string, Map<string, string>>
} {
  const groupsByArgName = new Map<string, VariableOccurrence[]>()
  occurrences.forEach(occurrence => {
    const group = groupsByArgName.get(occurrence.argName)
    if (group) group.push(occurrence)
    else groupsByArgName.set(occurrence.argName, [occurrence])
  })

  // Reserve single-occurrence argument names first so generated `_0`, `_1` suffixes never collide with them.
  const usedNames = new Set<string>()
  groupsByArgName.forEach((group, argName) => {
    if (group.length === 1) usedNames.add(argName)
  })

  const variableItems: Record<string, Variable> = {}
  const bindingsByPath = new Map<string, Map<string, string>>()

  const bind = (path: string, argName: string, varName: string) => {
    let pathBindings = bindingsByPath.get(path)
    if (!pathBindings) {
      pathBindings = new Map<string, string>()
      bindingsByPath.set(path, pathBindings)
    }
    pathBindings.set(argName, `$${varName}`)
  }

  groupsByArgName.forEach((group, argName) => {
    if (group.length === 1) {
      const occurrence = group[0]
      bind(occurrence.path, occurrence.argName, argName)
      variableItems[argName] = { type: occurrence.type, value: occurrence.value }
      return
    }

    let suffix = 0
    group.forEach(occurrence => {
      let candidate = `${argName}_${suffix}`
      while (usedNames.has(candidate)) {
        suffix += 1
        candidate = `${argName}_${suffix}`
      }
      usedNames.add(candidate)
      suffix += 1
      bind(occurrence.path, occurrence.argName, candidate)
      variableItems[candidate] = { type: occurrence.type, value: occurrence.value }
    })
  })

  return { variableItems, bindingsByPath }
}

/** The resolution-tree node for `fieldName`, whether it hangs off the parent directly or off its `__fields`. */
function childType(parentType: any, fieldName: string) {
  if (parentType.hasOwnProperty(fieldName)) return parentType[fieldName]
  return parentType.__fields ? parentType.__fields[fieldName] : undefined
}

/** Lists every `__args` value in the selection that must be hoisted into an operation variable, in document order. */
function extractVariables({
  jsonQuery,
  parentType,
  persisted,
  allArgsSet,
  path,
}: {
  jsonQuery: any
  parentType: any
  persisted: boolean
  allArgsSet?: Set<string>
  /** `undefined` above the root operation field, `''` at the root operation field, `'a'` / `'a.b'` for nested fields. */
  path: string | undefined
}): VariableOccurrence[] {
  if (!parentType || !jsonQuery || typeof jsonQuery !== 'object') return []

  const occurrences: VariableOccurrence[] = []

  if (path !== undefined) {
    if (persisted) {
      const useAllArgs = allArgsSet?.has(path) ?? false
      const schemaArgs = parentType.__args as Record<string, string> | undefined
      if (useAllArgs && schemaArgs) {
        const runtimeArgs = (jsonQuery.__args ?? {}) as Record<string, unknown>
        Object.keys(schemaArgs)
          .sort()
          .forEach(argName => {
            const value = Object.prototype.hasOwnProperty.call(runtimeArgs, argName) ? runtimeArgs[argName] : undefined
            occurrences.push({ path, argName, type: schemaArgs[argName], value })
          })
      } else if (jsonQuery.__args && schemaArgs) {
        const runtimeArgs = jsonQuery.__args as Record<string, unknown>
        Object.keys(runtimeArgs)
          .filter(argName => Object.prototype.hasOwnProperty.call(schemaArgs, argName))
          .sort()
          .forEach(argName => {
            occurrences.push({ path, argName, type: schemaArgs[argName], value: runtimeArgs[argName] })
          })
      }
    } else if (jsonQuery.__args) {
      Object.keys(jsonQuery.__args).forEach(argName => {
        const value = jsonQuery.__args[argName]
        if (value === undefined) return
        occurrences.push({ path, argName, type: parentType.__args[argName], value })
      })
    }
  }

  const fieldNames = Object.keys(jsonQuery).filter(
    fieldName => fieldName !== '__args' && jsonQuery[fieldName] !== null && typeof jsonQuery[fieldName] === 'object'
  )
  if (persisted && path !== undefined) fieldNames.sort()

  fieldNames.forEach(fieldName => {
    const nextPath = path === undefined ? '' : path === '' ? fieldName : `${path}.${fieldName}`
    occurrences.push(
      ...extractVariables({
        jsonQuery: jsonQuery[fieldName],
        parentType: childType(parentType, fieldName),
        persisted,
        allArgsSet,
        path: nextPath,
      })
    )
  })

  return occurrences
}

function toGraphql(
  jsonQuery: any,
  path: string,
  bindingsByPath: Map<string, Map<string, string>>,
  persisted = false
): string {
  const fieldEntries = entries(jsonQuery).filter(
    ([fieldName, fieldValue]) => fieldName !== '__args' && fieldValue !== false && fieldValue !== undefined
  )
  if (persisted) fieldEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  const fields = fieldEntries
    .map(([fieldName, fieldValue]) => {
      if (fieldValue !== null && typeof fieldValue === 'object') {
        const nextPath = path === '' ? fieldName : `${path}.${fieldName}`
        return `${fieldName}${toGraphql(fieldValue, nextPath, bindingsByPath, persisted)}`
      }
      return fieldName
    })
    .join(' ')

  const pathBindings = bindingsByPath.get(path)
  const validArgs = pathBindings ? Array.from(pathBindings.entries()) : []
  if (persisted) validArgs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  const argsQuery = validArgs.length
    ? `(${validArgs.map(([argName, varRef]) => `${argName}:${varRef}`).join(',')})`
    : ''

  return `${argsQuery} ${fields ? `{ ${fields} }` : ''}`
}
