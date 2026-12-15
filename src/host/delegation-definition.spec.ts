import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { findDelegationDefinition, isDelegationDefinition } from './delegation-definition.ts'

const delegation = {
  name: 'delegate',
  parameters: { properties: { description: { type: 'string' }, prompt: { type: 'string' } } },
  output: { schema: { properties: { kind: { const: 'activation' } } } },
} as unknown as ToolDefinition

describe('delegation definition detection', () => {
  it('recognizes the activation schema regardless of the configured tool name', () => {
    expect(isDelegationDefinition(delegation)).toBe(true)
    expect(isDelegationDefinition({ ...delegation, name: 'subagent' })).toBe(true)
  })

  it('rejects unrelated tools and incomplete schemas', () => {
    expect(isDelegationDefinition(undefined)).toBe(false)
    expect(isDelegationDefinition({
      ...delegation,
      output: { schema: { properties: { kind: { const: 'text' } } } },
    } as unknown as ToolDefinition)).toBe(false)
    expect(isDelegationDefinition({
      ...delegation,
      parameters: { properties: { prompt: { type: 'string' } } },
    } as unknown as ToolDefinition)).toBe(false)
  })

  it('prefers the regular subagent declaration when a fork variant is also declared', () => {
    const fork = { ...delegation, name: 'subagent_fork' } as unknown as ToolDefinition
    const regular = { ...delegation, name: 'subagent' } as unknown as ToolDefinition
    expect(findDelegationDefinition([fork, regular])).toBe(regular)
    expect(findDelegationDefinition([fork])).toBe(fork)
    const renamed = { ...delegation, name: 'other' } as unknown as ToolDefinition
    expect(findDelegationDefinition([renamed])).toBe(renamed)
  })
})
