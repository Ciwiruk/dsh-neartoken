import { describe, expect, it, vi } from 'vitest'
import type { SubagentSettings } from '../protocol.ts'
import { expandRoutes, parsePricing } from './pricing.ts'
import { buildChildCatalog, saveChildSettings } from './subagent-settings.ts'

const routes = expandRoutes(parsePricing({
  data: [
    { model_name: 'gpt-a', enable_groups: ['basic', 'premium', 'legacy'], reasoning_levels: ['low'] },
    { model_name: 'gpt-b', enable_groups: ['basic'], reasoning_levels: ['medium'] },
    { model_name: 'hidden', enable_groups: ['premium'] },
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

  it('drops retired stored keys before returning settings the editor will save back', () => {
    const legacy = {
      ...settings,
      allowAgentSelection: true,
      models: { ...settings.models, 'gpt-retired': settings.models['gpt-a']!, hidden: settings.models['gpt-a']! },
    } as SubagentSettings
    const refreshed = buildChildCatalog(legacy, routes, ['gpt-a'], {}, undefined)
    expect(refreshed.settings).toEqual(settings)
    expect(refreshed.settings).not.toHaveProperty('allowAgentSelection')
    expect(refreshed.settings.models).not.toHaveProperty('gpt-retired')
  })

  it('lets an unrelated edit save after the server catalog drops a retired rule', async () => {
    const legacy = {
      ...settings,
      models: { ...settings.models, 'gpt-retired': settings.models['gpt-a']! },
    }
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
