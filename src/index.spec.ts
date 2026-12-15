import { describe, expect, it } from 'vitest'
import { inject } from './index.ts'

describe('plugin inject', () => {
  it('requires only the LLM registry so LLM-only profiles keep the provider and settings', () => {
    expect(inject).toEqual(['llm'])
  })
})
