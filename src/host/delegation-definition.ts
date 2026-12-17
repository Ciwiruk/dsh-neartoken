/**
 * Structural detection of the Host's delegation tool, independent of its
 * configured name or registration order.
 *
 * @module
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

interface SchemaShape {
  properties?: Record<string, unknown>
}

/**
 * A delegation tool is the tool whose output is an activation record and whose
 * input takes the parent's instruction (`prompt`) plus a short `description`.
 */
export function isDelegationDefinition(definition: ToolDefinition | undefined): definition is ToolDefinition {
  if (!definition) return false
  const parameters = definition.parameters as SchemaShape | undefined
  const output = definition.output.schema as SchemaShape | undefined
  const kind = output?.properties?.kind as { const?: unknown } | undefined
  const properties = parameters?.properties
  return kind?.const === 'activation'
    && properties !== undefined && 'description' in properties && 'prompt' in properties
}

/**
 * Pick the delegation tool from a model step's declarations. When both a
 * regular and a fork variant are declared, the regular one is the default;
 * otherwise the first matching declaration is used under its real name.
 */
export function findDelegationDefinition(definitions: readonly ToolDefinition[]): ToolDefinition | undefined {
  const matches = definitions.filter(isDelegationDefinition)
  return matches.find(definition => definition.name === 'subagent') ?? matches[0]
}
