import { describe, expect, it, vi } from 'vitest'
import type { SubagentRule, SubagentSettings } from '../protocol.ts'
import { expandRoutes, parsePricing } from './pricing.ts'
import { buildChildCatalog, saveChildSettings } from './subagent-settings.ts'

const routes = expandRoutes(parsePricing({
  data: [
    { model_name: 'gpt-a', enable_groups: ['basic', 'premium', 'legacy'], reasoning_levels: ['low'] },
    { model_name: 'gpt-b', enable_groups: ['basic'], reasoning_levels: ['medium'] },
    { model_name: 'hidden', enable_groups: ['premium'], reasoning_levels: ['medium'] },
  ],
  group_refs: { basic: '#1', premium: '#8' }, group_ratio: { premium: 0.25 },
}))
const settings: SubagentSettings = {
  enabled: true,
  models: { 'gpt-a': {
    selectable: false, sameModel: 'defaults', groupRef: '#8', tier: 'fast', effort: 'high',
    groups: [], tiers: [], efforts: [],
  } },
}
const hiddenRule: SubagentRule = {
  selectable: false, sameModel: 'inherit', groupRef: '#8', tier: 'default', effort: 'medium',
  groups: [], tiers: [], efforts: ['medium'],
}
const legacy: SubagentSettings = {
  ...settings,
  models: { ...settings.models, hidden: hiddenRule, 'gpt-retired': settings.models['gpt-a']! },
}
const catalog = buildChildCatalog(settings, routes, ['gpt-a', 'gpt-b'], { 'gpt-a': { reasoning: ['high'] } }, {
  allowedRoutes: () => [{ provider: 'other', model: 'gpt-a' }, { provider: 'neartoken', model: 'gpt-b' }],
})

describe('NearToken subagent preferences', () => {
  it('keeps DSH-restricted defaults editable and exposes only visible models, stable refs and effective efforts', () => {
    expect(catalog.models).toEqual([
      { model: 'gpt-a', groups: [{ ref: '#1', name: 'basic', ratio: 1 }, { ref: '#8', name: 'premium', ratio: 0.25 }], efforts: ['high'], dshAllowed: false },
      { model: 'gpt-b', groups: [{ ref: '#1', name: 'basic', ratio: 1 }], efforts: ['medium'], dshAllowed: true },
    ])
    expect(buildChildCatalog(settings, routes, [], {}, undefined).models.every(item => !item.dshAllowed)).toBe(true)
  })

  it('retains hidden and retired rules for removal without exposing hidden choices', () => {
    const stored = { ...legacy, allowAgentSelection: true } as SubagentSettings
    const refreshed = buildChildCatalog(stored, routes, ['gpt-a'], {}, undefined)
    expect(refreshed.models.map(entry => entry.model)).toEqual(['gpt-a'])
    expect(refreshed.settings).toEqual(legacy)
    expect(refreshed.settings).not.toHaveProperty('allowAgentSelection')
  })

  it('does not discard stored rules when the catalog is temporarily unavailable', () => {
    const refreshed = buildChildCatalog(legacy, routes, ['gpt-a'], {}, undefined)
    expect(refreshed.models.map(entry => entry.model)).toEqual(['gpt-a'])
    const unavailable = buildChildCatalog(legacy, [], [], {}, undefined)
    expect(unavailable.models).toEqual([])
    expect(unavailable.settings).toEqual(legacy)
  })

  it('lets an unrelated edit save without deleting hidden or retired rules', async () => {
    const refreshed = buildChildCatalog(legacy, routes, ['gpt-a', 'gpt-b'], { 'gpt-a': { reasoning: ['high'] } }, undefined)
    const edited: SubagentSettings = {
      ...refreshed.settings,
      models: {
        ...refreshed.settings.models,
        'gpt-b': {
          selectable: false, sameModel: 'inherit', groupRef: '#1', tier: 'default', effort: 'medium',
          groups: ['#1'], tiers: [], efforts: ['medium'],
        },
      },
    }
    const update = vi.fn(async () => {})
    expect(await saveChildSettings(refreshed, edited, { update }, 'entry')).toBeUndefined()
    expect(update).toHaveBeenCalledWith('entry', { subagents: edited })
    expect(edited.models).toEqual({
      ...legacy.models,
      'gpt-b': {
        selectable: false, sameModel: 'inherit', groupRef: '#1', tier: 'default', effort: 'medium',
        groups: ['#1'], tiers: [], efforts: ['medium'],
      },
    })
    const restored = buildChildCatalog(edited, routes, [], { 'gpt-a': { reasoning: ['high'] } }, undefined)
    expect(restored.models.find(entry => entry.model === 'hidden')?.efforts).toContain('medium')
    expect(restored.settings.models.hidden).toEqual(hiddenRule)
  })

  it('lets an unrelated edit save against an empty catalog without deleting stored rules', async () => {
    const unavailable = buildChildCatalog(legacy, [], [], {}, undefined)
    const edited: SubagentSettings = { ...unavailable.settings, enabled: false }
    const update = vi.fn(async () => {})
    expect(await saveChildSettings(unavailable, edited, { update }, 'entry')).toBeUndefined()
    expect(update).toHaveBeenCalledWith('entry', { subagents: { ...legacy, enabled: false } })
  })

  it('allows explicit removal of unavailable rules but rejects edits or additions to them', async () => {
    const refreshed = buildChildCatalog(legacy, routes, ['gpt-a'], { 'gpt-a': { reasoning: ['high'] } }, undefined)
    const models: Record<string, SubagentRule> = { ...refreshed.settings.models }
    delete models['gpt-retired']
    const update = vi.fn(async () => {})
    expect(await saveChildSettings(refreshed, { ...refreshed.settings, models }, { update }, 'entry')).toBeUndefined()
    expect(update).toHaveBeenCalledWith('entry', { subagents: { enabled: true, models } })

    update.mockClear()
    const altered = {
      ...refreshed.settings.models,
      'gpt-retired': { ...legacy.models['gpt-retired']!, tier: 'default' as const },
    }
    expect(await saveChildSettings(refreshed, { ...refreshed.settings, models: altered }, { update }, 'entry'))
      .toHaveProperty('message')
    const added = { ...refreshed.settings.models, ghost: settings.models['gpt-a']! }
    expect(await saveChildSettings(refreshed, { ...refreshed.settings, models: added }, { update }, 'entry'))
      .toHaveProperty('message')
    expect(update).not.toHaveBeenCalled()
  })

  it('persists only the policy, not the transient DSH permissions or catalog', async () => {
    const update = vi.fn(async () => {})
    expect(await saveChildSettings(catalog, settings, { update }, 'entry')).toBeUndefined()
    expect(update).toHaveBeenCalledWith('entry', { subagents: settings })
    await expect(saveChildSettings(catalog, settings, undefined, 'entry')).rejects.toThrow('settings service')
  })

  it('treats a throwing DSH selection policy as denying every explicit model', () => {
    const catalog = buildChildCatalog(settings, routes, ['gpt-a', 'gpt-b'], {}, {
      allowedRoutes: () => { throw new Error('malformed DSH selection settings') },
    })
    expect(catalog.models).toEqual([
      { model: 'gpt-a', groups: [{ ref: '#1', name: 'basic', ratio: 1 }, { ref: '#8', name: 'premium', ratio: 0.25 }], efforts: ['low'], dshAllowed: false },
      { model: 'gpt-b', groups: [{ ref: '#1', name: 'basic', ratio: 1 }], efforts: ['medium'], dshAllowed: false },
    ])
  })

  it('rejects a group from another model before writing', async () => {
    const update = vi.fn(async () => {})
    const invalid = { ...settings, models: { 'gpt-b': settings.models['gpt-a'] } }
    expect(await saveChildSettings(catalog, invalid, { update }, 'entry')).toHaveProperty('message')
    expect(update).not.toHaveBeenCalled()
  })
})
