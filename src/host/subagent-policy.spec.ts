import { describe, expect, it } from 'vitest'
import type { ChildRoute, SubagentCatalog, SubagentRule } from '../protocol.ts'
import { resolveChildRoute, validateSettings } from './subagent-policy.ts'

const model = 'gpt-a'
const parent: ChildRoute = { model, groupRef: '#2', tier: 'ultrafast', effort: 'high' }
const defaults: ChildRoute = { model, groupRef: '#9', tier: 'fast', effort: '' }

function catalog(): SubagentCatalog {
  const rule: SubagentRule = {
    selectable: true, sameModel: 'inherit', groupRef: '#9', tier: 'fast', effort: '',
    groups: ['#9'], tiers: ['default'], efforts: ['low'],
  }
  return {
    settings: { enabled: true, models: { [model]: rule } },
    models: [
      {
        model, dshAllowed: true, efforts: ['low', 'high'],
        groups: [{ ref: '#2', name: 'Premium', ratio: 2 }, { ref: '#9', name: 'Renamed', ratio: 1 }],
      },
      { model: 'other', dshAllowed: false, efforts: [], groups: [{ ref: '#2', name: 'Premium', ratio: 2 }] },
    ],
  }
}

describe('resolveChildRoute', () => {
  it('inherits a same-model snapshot without requiring a configured or selectable model', () => {
    const c = catalog()
    c.settings = { enabled: true, models: {} }
    c.models[0].dshAllowed = false
    const result = resolveChildRoute(c, model, parent, {}, false)
    expect(result).toEqual(parent)
    expect(result).not.toBe(parent)
  })

  it('uses only the target defaults on a model change, even with a shared group', () => {
    const c = catalog()
    expect(resolveChildRoute(c, model, { ...parent, model: 'other' }, {}, false)).toEqual(defaults)
    expect(() => resolveChildRoute(c, 'other', parent, {}, false)).toThrow(/No billing group/)
  })

  it('keeps same-model defaults independent of explicit model permission', () => {
    const c = catalog()
    c.settings.models[model].sameModel = 'defaults'
    c.models[0].dshAllowed = false
    validateSettings(c, c.settings)
    expect(resolveChildRoute(c, model, parent, {}, false)).toEqual(defaults)
    expect(() => resolveChildRoute(c, model, parent, {}, true)).toThrow(/Explicit selection/)
  })

  it('requires model selection authorization for explicit requests', () => {
    const c = catalog()
    expect(resolveChildRoute(c, model, undefined, {}, true)).toEqual(defaults)
    c.settings.models[model].selectable = false
    expect(() => resolveChildRoute(c, model, undefined, {}, true)).toThrow(/Explicit selection/)
    c.settings.models[model].selectable = true
    expect(() => resolveChildRoute(c, model, parent, { tier: 'fast' }, false)).toThrow(/not allowed/)
    c.settings.enabled = false
    expect(() => resolveChildRoute(c, model, undefined, {}, false)).toThrow(/disabled/)
  })

  it('allows independent overrides on an implicit route, including clearing the tier', () => {
    const c = catalog()
    c.models[0].dshAllowed = false
    c.settings.models[model].selectable = false
    const choices = { groupRef: '#9', tier: 'default', effort: 'low' } as const
    const child = resolveChildRoute(c, model, parent, choices, false)
    expect(child).toEqual({ model, ...choices })
    expect(resolveChildRoute(c, model, child, {}, false)).toEqual(child)
  })

  it('rejects every unchecked value even when it equals an inherited value or default', () => {
    const c = catalog()
    for (const override of [{ groupRef: '#2' }, { tier: 'fast' }, { effort: 'high' }] as const) {
      expect(() => resolveChildRoute(c, model, parent, override, false)).toThrow(/not allowed/)
    }
    c.settings.models[model].groups = []
    expect(() => resolveChildRoute(c, model, parent, { groupRef: '#9' }, false)).toThrow(/not allowed/)
  })

  it('does not use an override to bypass an unconfigured cross-model default', () => {
    const c = catalog()
    c.settings.models[model].groupRef = ''
    validateSettings(c, c.settings)
    expect(() => resolveChildRoute(c, model, undefined, { groupRef: '#9' }, true)).toThrow(/No billing group/)
  })

  it('rejects removed groups, retired efforts and inline group ids at dispatch', () => {
    const c = catalog()
    c.models[0].groups.pop()
    expect(() => resolveChildRoute(c, model, undefined, {}, false)).toThrow(/unavailable/)
    expect(() => resolveChildRoute(c, model, parent, { groupRef: '#9' }, false)).toThrow(/unavailable/)
    expect(() => resolveChildRoute(c, 'Premium::gpt-a', parent, {}, false)).toThrow(/Unknown/)
    c.models[0].efforts.pop()
    expect(() => resolveChildRoute(c, model, parent, {}, false)).toThrow(/reasoning effort/)
  })
})

describe('validateSettings', () => {
  it('rejects malformed posted values, missing members and unsupported fields', () => {
    const c = catalog()
    const rule = c.settings.models[model]
    const invalid: unknown[] = [
      null, [], {}, { ...c.settings, enabled: 1 }, { ...c.settings, models: [] },
      { ...c.settings, allowAgentSelection: true },
    ]
    for (const value of invalid) {
      expect(() => validateSettings(c, value)).toThrow()
    }
    for (const patch of [
      { selectable: 'false' }, { sameModel: 'fallback' }, { groups: '#9' }, { groups: ['#9', '#9'] },
      { tiers: null }, { efforts: [1] }, { groupRef: 'Renamed' }, { groups: ['#3'] }, { tier: 'slow' },
      { tiers: ['standard'] }, { effort: 'max' }, { efforts: ['max'] }, { unrecognized: true },
    ]) {
      const models = { [model]: { ...rule, ...patch } }
      expect(() => validateSettings(c, { ...c.settings, models })).toThrow()
    }
  })

  it('rejects reserved model keys even if offered by the site', () => {
    const c = catalog()
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      c.models.push({ ...c.models[0], model: key })
      const models = { [key]: c.settings.models[model] }
      expect(() => validateSettings(c, { ...c.settings, models })).toThrow(/Unknown/)
    }
  })

  it('accepts only unchanged stored rules for models outside the current catalog', () => {
    const c = catalog()
    const retired: SubagentRule = {
      selectable: false, sameModel: 'inherit', groupRef: '#7', tier: 'default', effort: '',
      groups: ['#7'], tiers: [], efforts: [],
    }
    c.settings.models.retired = retired
    validateSettings(c, c.settings)
    const altered = { ...c.settings.models, retired: { ...retired, groupRef: '#8' } }
    expect(() => validateSettings(c, { ...c.settings, models: altered })).toThrow(/Unknown/)
    const added = { ...c.settings.models, ghost: { ...retired } }
    expect(() => validateSettings(c, { ...c.settings, models: added })).toThrow(/Unknown/)
    const removed = { ...c.settings.models }
    delete removed.retired
    expect(() => validateSettings(c, { ...c.settings, models: removed })).not.toThrow()
  })

  it('validates choices against their own model, including GPT-only tier options', () => {
    const c = catalog()
    const rule: SubagentRule = {
      selectable: false, sameModel: 'inherit', groupRef: '#2', tier: 'default', effort: '',
      groups: [], tiers: [], efforts: [],
    }
    c.settings.models.other = rule
    validateSettings(c, c.settings)
    const invalid: Partial<SubagentRule>[] = [{ groupRef: '#9' }, { effort: 'low' }, { tier: 'fast' }, { tiers: ['default'] }]
    for (const patch of invalid) {
      c.settings.models.other = { ...rule, ...patch }
      expect(() => validateSettings(c, c.settings)).toThrow()
    }
  })
})
