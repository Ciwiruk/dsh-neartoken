/**
 * The NearToken delegation tools: options only show configured, permitted
 * choices; spawning validates every override against the allow-list and hands
 * the approved request to the native tool through the async-local handoff.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { SubagentCatalog, SubagentRule } from '../protocol.ts'
import { currentChildRequest } from './subagent-handoff.ts'
import { registerSubagentTools, renderSubagentGuidance } from './subagent-tools.ts'

interface CatalogOptions {
  enabled?: boolean
  dshA?: boolean
  dshB?: boolean
  dshGlm?: boolean
  dshRestricted?: boolean
}

function makeRule(patch: Partial<SubagentRule> = {}): SubagentRule {
  return {
    selectable: true, sameModel: 'inherit', groupRef: '#9', tier: 'default', effort: '',
    groups: [], tiers: [], efforts: [], ...patch,
  }
}

function makeCatalog(rules: Record<string, SubagentRule> = {}, options: CatalogOptions = {}): SubagentCatalog {
  return {
    settings: {
      enabled: options.enabled ?? true,
      models: rules,
    },
    models: [
      {
        model: 'gpt-a', efforts: ['low', 'high'], dshAllowed: options.dshA ?? true,
        groups: [{ ref: '#2', name: 'Premium', ratio: 2 }, { ref: '#9', name: 'Cheap', ratio: 1 }],
      },
      {
        model: 'gpt-b', efforts: ['low', 'medium'], dshAllowed: options.dshB ?? true,
        groups: [{ ref: '#5', name: 'Budget', ratio: 0.5 }],
      },
      {
        model: 'glm-5', efforts: [], dshAllowed: options.dshGlm ?? true,
        groups: [{ ref: '#3', name: 'GLM', ratio: 1 }],
      },
      {
        model: 'gpt-restricted', efforts: ['low'], dshAllowed: options.dshRestricted ?? false,
        groups: [{ ref: '#5', name: 'Budget', ratio: 0.5 }],
      },
    ],
  }
}

const selectableNative = {
  name: 'subagent',
  parameters: {
    type: 'object',
    properties: {
      provider: { type: 'string' }, model: { type: 'string' },
      reasoning_effort: { type: 'string' }, description: { type: 'string' }, prompt: { type: 'string' },
    },
  },
  output: { schema: { type: 'object', properties: { kind: { const: 'activation' } } } },
} as unknown as ToolDefinition

const lockedNative = {
  name: 'subagent',
  parameters: { type: 'object', properties: { description: { type: 'string' }, prompt: { type: 'string' } } },
  output: { schema: { type: 'object', properties: { kind: { const: 'activation' } } } },
} as unknown as ToolDefinition

function parentAgent(model = 'gpt-a', provider = 'neartoken'): Agent {
  return {
    id: 'parent',
    model: { current: () => ({ provider, model }) },
  } as unknown as Agent
}

function makeExec(parent: Agent, native: ToolDefinition, extra: Record<string, unknown> = {}): ToolRunContext {
  return {
    agent: parent,
    toolStep: {
      declarations: [native],
      declares: (definition: ToolDefinition) => definition === native,
    },
    signal: new AbortController().signal,
    deferContext: vi.fn(),
    concludeTurn: vi.fn(),
    ...extra,
  } as unknown as ToolRunContext & { deferContext: ReturnType<typeof vi.fn>; concludeTurn: ReturnType<typeof vi.fn> }
}

function okBatch(input: any, overrides: Record<string, unknown> = {}) {
  return {
    results: [{
      callId: input.calls[0].id,
      result: { isError: false, value: 'started child', content: [{ type: 'text', text: 'started subagent child' }] },
    }],
    additionalContexts: [],
    concluded: false,
    ...overrides,
  }
}

function setup(catalog: SubagentCatalog, modelSelection?: unknown) {
  const definitions = new Map<string, ToolDefinition>()
  let spawns = 0
  const execute = vi.fn(async (input: any): Promise<any> => {
    currentChildRequest('parent', 'sim-child-' + String(++spawns))
    return okBatch(input)
  })
  const ctx = {
    get(name: string) {
      return name === 'subagentModelSelection' ? modelSelection : undefined
    },
    tools: {
      register(definition: ToolDefinition) {
        definitions.set(definition.name, definition)
        return () => { definitions.delete(definition.name) }
      },
      execute,
    },
    effect(executeEffect: () => unknown) {
      const dispose = executeEffect()
      return () => { if (typeof dispose === 'function') dispose() }
    },
  } as unknown as Context
  const dispose = registerSubagentTools(ctx, { catalog: async () => catalog })
  return {
    dispose, definitions, execute,
    optionsTool: definitions.get('neartoken_subagent_options')!,
    spawnTool: definitions.get('neartoken_subagent')!,
  }
}

function nestedArguments(execute: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const input = execute.mock.calls[0]?.[0] as any
  return JSON.parse(input.calls[0].arguments)
}

describe('NearToken subagent tools', () => {
  it('registers both tools and removes them together with its disposer', async () => {
    const h = setup(makeCatalog({ 'gpt-a': makeRule() }))
    expect([...h.definitions.keys()].sort()).toEqual(['neartoken_subagent', 'neartoken_subagent_options'])
    h.dispose()
    expect(h.definitions.size).toBe(0)
  })

  it('lists the parent model for implicit same-model inheritance even with no configured rule, and hides unauthorized models', async () => {
    const h = setup(makeCatalog({
      'gpt-b': makeRule({ selectable: true, groupRef: '#5', groups: ['#5'] }),
      'gpt-restricted': makeRule({ selectable: true, groupRef: '#5', groups: ['#5'] }),
    }))
    const parent = parentAgent('gpt-a')
    const listed = JSON.parse(String(await h.optionsTool.execute({}, makeExec(parent, selectableNative))) as string)
    expect(listed).toEqual([
      { model: 'gpt-a', selectable: false, parent: true },
      { model: 'gpt-b', selectable: true, parent: false },
    ])
    const detail = JSON.parse(String(await h.optionsTool.execute({ model: 'gpt-b' }, makeExec(parent, selectableNative))) as string)
    expect(detail).toEqual({
      model: 'gpt-b', selectable: true, dshAllowed: true, parent: false,
      defaults: { group: '#5', service_tier: 'default', reasoning_effort: '' },
      groups: [{ ref: '#5', name: 'Budget', ratio: 0.5 }], service_tiers: [], reasoning_efforts: [],
    })
    await expect(h.optionsTool.execute({ model: 'gpt-a' }, makeExec(parent, selectableNative))).resolves.toBe(JSON.stringify({
      model: 'gpt-a', selectable: false, dshAllowed: true, parent: true, defaults: 'inherit',
      groups: [], service_tiers: [], reasoning_efforts: [],
    }))
    await expect(h.optionsTool.execute({ model: 'missing' }, makeExec(parent, selectableNative))).rejects.toThrow(/unavailable/)
    await expect(h.optionsTool.execute({ model: '' }, makeExec(parent, selectableNative))).resolves.toBe(JSON.stringify(listed))
  })

  it('exposes only the configured defaults and permitted override lists for a selectable model', async () => {
    const h = setup(makeCatalog({
      'gpt-b': makeRule({
        selectable: true, groupRef: '#5', tier: 'fast', effort: 'medium',
        groups: ['#5'], tiers: ['fast', 'ultrafast'], efforts: ['low'],
      }),
    }))
    const parent = parentAgent('gpt-a')
    const detail = JSON.parse(String(await h.optionsTool.execute({ model: 'gpt-b' }, makeExec(parent, selectableNative))) as string)
    expect(detail).toEqual({
      model: 'gpt-b', selectable: true, dshAllowed: true, parent: false,
      defaults: { group: '#5', service_tier: 'fast', reasoning_effort: 'medium' },
      groups: [{ ref: '#5', name: 'Budget', ratio: 0.5 }],
      service_tiers: ['fast', 'ultrafast'], reasoning_efforts: ['low'],
    })
  })

  it('refuses options when the feature is disabled or the native tool is unavailable', async () => {
    const ungranted = setup(makeCatalog({ 'gpt-a': makeRule() }, { enabled: false }))
    await expect(ungranted.optionsTool.execute({}, makeExec(parentAgent(), selectableNative))).rejects.toThrow(/disabled/)
    const hidden = setup(makeCatalog({ 'gpt-a': makeRule() }))
    const exec = makeExec(parentAgent(), selectableNative)
    ;(exec as any).toolStep = { declarations: [selectableNative], declares: () => false }
    await expect(hidden.optionsTool.execute({}, exec)).rejects.toThrow(/unavailable/)
    const noSchema = setup(makeCatalog({ 'gpt-a': makeRule() }))
    await expect(noSchema.optionsTool.execute({}, makeExec(parentAgent(), {
      ...selectableNative,
      output: { schema: { type: 'object', properties: { kind: { const: 'text' } } } },
    } as unknown as ToolDefinition))).rejects.toThrow(/unavailable/)
  })

  it('spawns an explicit permitted model with allowed overrides and forwards the request and batch side effects', async () => {
    const h = setup(makeCatalog({
      'gpt-a': makeRule(),
      'gpt-b': makeRule({
        selectable: true, groupRef: '#5', tier: 'fast', effort: 'medium',
        groups: ['#5'], tiers: ['fast', 'ultrafast'], efforts: ['low'],
      }),
    }))
    const parent = parentAgent('gpt-a')
    const context = { type: 'text', text: 'deferred instruction' }
    h.execute.mockImplementation(async (input: any) => {
      currentChildRequest('parent', 'auditor-child')
      return okBatch(input, { additionalContexts: [context], concluded: true })
    })
    const exec = makeExec(parent, selectableNative)
    const result = await h.spawnTool.execute({
      description: 'audit', prompt: 'read the files', name: 'auditor',
      model: 'gpt-b', group: '#5', service_tier: 'ultrafast', reasoning_effort: 'low',
    }, exec)
    expect(result).toBe('started subagent child')
    expect(h.execute).toHaveBeenCalledTimes(1)
    const input = h.execute.mock.calls[0]![0] as any
    expect(input.agent).toBe(parent)
    expect(input.toolStep).toBe((exec as any).toolStep)
    expect(input.signal).toBe((exec as any).signal)
    expect(input.calls).toHaveLength(1)
    expect(input.calls[0]).toMatchObject({ type: 'tool-call', name: 'subagent' })
    expect(typeof input.calls[0].id).toBe('string')
    expect(JSON.parse(input.calls[0].arguments)).toEqual({
      description: 'audit', prompt: 'read the files', name: 'auditor',
      provider: 'neartoken', model: 'gpt-b', reasoning_effort: 'low',
    })
    expect((exec as any).deferContext).toHaveBeenCalledWith(context)
    expect((exec as any).concludeTurn).toHaveBeenCalledTimes(1)
  })

  it('names the parent route for an inherited effort override without making it an explicit NearToken selection', async () => {
    const h = setup(makeCatalog({
      'gpt-a': makeRule({
        selectable: false, sameModel: 'inherit', groupRef: '#9', tier: 'fast', effort: '',
        groups: ['#2'], tiers: ['fast'], efforts: ['high'],
      }),
    }))
    const parent = parentAgent('gpt-a')
    let seen: unknown
    h.execute.mockImplementation(async (input: any) => {
      seen = currentChildRequest('parent', 'implicit-child')
      return okBatch(input)
    })
    const exec = makeExec(parent, selectableNative)
    await expect(h.spawnTool.execute({
      description: 'same model', prompt: 'work', name: 'helper',
      group: '#2', service_tier: 'fast', reasoning_effort: 'high',
    }, exec)).resolves.toBe('started subagent child')
    expect(nestedArguments(h.execute)).toEqual({
      description: 'same model', prompt: 'work', name: 'helper',
      provider: 'neartoken', model: 'gpt-a', reasoning_effort: 'high',
    })
    expect(seen).toEqual({
      targetModel: 'gpt-a', explicitModel: false,
      overrides: { groupRef: '#2', tier: 'fast', effort: 'high' },
    })
  })

  it('rejects explicit model selection when unselectable, restricted by DSH, or unknown; implicit parent stays allowed', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule({ selectable: false, sameModel: 'defaults', groupRef: '#9' }),
      'gpt-restricted': makeRule({ selectable: true }),
    })
    const h = setup(c)
    const parent = parentAgent('gpt-a')
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', model: 'gpt-a' }, makeExec(parent, selectableNative))).rejects.toThrow(/unavailable/)
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', model: 'gpt-restricted' }, makeExec(parent, selectableNative))).rejects.toThrow(/unavailable/)
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', model: 'missing' }, makeExec(parent, selectableNative))).rejects.toThrow(/unavailable/)
    // Implicit selection of the same model still works even though explicit selection is locked.
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p' }, makeExec(parent, selectableNative))).resolves.toBe('started subagent child')
    // A parent that is not a NearToken route cannot inherit a NearToken route.
    const foreign = parentAgent('gpt-a', 'other')
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p' }, makeExec(foreign, selectableNative))).rejects.toThrow(/unavailable/)
  })

  it('rejects every override outside the model allow-list, including empty lists', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule({
        selectable: false, sameModel: 'inherit', groupRef: '#9', tier: 'default', effort: '',
        groups: ['#2'], tiers: ['fast'], efforts: ['high'],
      }),
    })
    const h = setup(c)
    const parent = parentAgent('gpt-a')
    const exec = makeExec(parent, selectableNative)
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', group: '#9' }, exec)).rejects.toThrow(/billing group not permitted/)
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', service_tier: 'ultrafast' }, exec)).rejects.toThrow(/service tier not permitted/)
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', reasoning_effort: 'low' }, exec)).rejects.toThrow(/reasoning effort not permitted/)
    c.settings.models['gpt-a'].groups = []
    c.settings.models['gpt-a'].tiers = []
    c.settings.models['gpt-a'].efforts = []
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', group: '#2' }, exec)).rejects.toThrow(/billing group not permitted/)
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', service_tier: 'fast' }, exec)).rejects.toThrow(/service tier not permitted/)
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', reasoning_effort: 'high' }, exec)).rejects.toThrow(/reasoning effort not permitted/)
    expect(h.execute).not.toHaveBeenCalled()
  })

  it('only offers provider/model selection when the native schema exposes it and blocks non-GPT service tiers', async () => {
    const c = makeCatalog({
      'gpt-b': makeRule({ selectable: true, groupRef: '#5' }),
      'glm-5': makeRule({ selectable: true, groupRef: '#3', groups: ['#3'], efforts: [] }),
    })
    const locked = setup(c)
    const listed = JSON.parse(String(await locked.optionsTool.execute({}, makeExec(parentAgent('gpt-a'), lockedNative))) as string)
    expect(listed).toEqual([{ model: 'gpt-a', selectable: false, parent: true }])
    await expect(locked.spawnTool.execute({ description: 'd', prompt: 'p', model: 'gpt-b' }, makeExec(parentAgent('gpt-a'), lockedNative))).rejects.toThrow(/unavailable/)

    const h = setup(c)
    const glm = JSON.parse(String(await h.optionsTool.execute({ model: 'glm-5' }, makeExec(parentAgent('gpt-a'), selectableNative))) as string)
    expect(glm.service_tiers).toEqual([])
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', model: 'glm-5', service_tier: 'default' }, makeExec(parentAgent('gpt-a'), selectableNative))).rejects.toThrow(/service tier not permitted/)
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', model: 'glm-5' }, makeExec(parentAgent('gpt-a'), selectableNative))).resolves.toBe('started subagent child')
  })

  it('propagates a native error result and rejects when the batch omits the result', async () => {
    const h = setup(makeCatalog({ 'gpt-a': makeRule() }))
    const parent = parentAgent('gpt-a')
    const exec = makeExec(parent, selectableNative)
    h.execute.mockResolvedValueOnce({
      results: [{ callId: 'x', result: { isError: true, error: { message: 'native refused child' }, content: [] } }],
      additionalContexts: [], concluded: false,
    })
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p' }, exec)).rejects.toThrow('native refused child')
    h.execute.mockResolvedValueOnce({ results: [], additionalContexts: [], concluded: false })
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p' }, exec)).rejects.toThrow(/missing delegation result/)
  })

  it('cleans up the handoff when nested execution throws, so the next launch starts fresh', async () => {
    const h = setup(makeCatalog({ 'gpt-a': makeRule() }))
    const parent = parentAgent('gpt-a')
    const exec = makeExec(parent, selectableNative)
    let late: (() => unknown) | undefined
    h.execute.mockImplementationOnce(async () => {
      late = () => currentChildRequest('parent', 'child-after-failure')
      throw new Error('approval denied')
    })
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p' }, exec)).rejects.toThrow('approval denied')
    expect(late?.()).toBeUndefined()

    let fresh: unknown
    h.execute.mockImplementationOnce(async (input: any) => {
      fresh = currentChildRequest('parent', 'child-next')
      return okBatch(input)
    })
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p' }, exec)).resolves.toBe('started subagent child')
    expect(fresh).toEqual({ targetModel: 'gpt-a', explicitModel: false, overrides: {} })
  })

  it('invokes the detected delegation tool under its configured name', async () => {
    const renamed = { ...selectableNative, name: 'delegate' } as unknown as ToolDefinition
    const h = setup(makeCatalog({
      'gpt-a': makeRule(),
      'gpt-b': makeRule({ selectable: true, groupRef: '#5', groups: ['#5'] }),
    }))
    await expect(h.spawnTool.execute({
      description: 'd', prompt: 'p', model: 'gpt-b',
    }, makeExec(parentAgent('gpt-a'), renamed))).resolves.toBe('started subagent child')
    const input = h.execute.mock.calls[0]![0] as any
    expect(input.calls[0].name).toBe('delegate')
  })

  it('passes the parent route explicitly when the DSH default would send an implicit child elsewhere', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule({ efforts: ['high'] }) })
    const defaultRoute = { defaultRoute: () => ({ provider: 'neartoken', model: 'gpt-b' }) }
    const h = setup(c, defaultRoute)
    const parent = parentAgent('gpt-a')
    await expect(h.spawnTool.execute({
      description: 'd', prompt: 'p', reasoning_effort: 'high',
    }, makeExec(parent, selectableNative))).resolves.toBe('started subagent child')
    expect(nestedArguments(h.execute)).toEqual({
      description: 'd', prompt: 'p', provider: 'neartoken', model: 'gpt-a', reasoning_effort: 'high',
    })

    const sameDefault = setup(c, {
      defaultRoute: () => ({ provider: 'neartoken', model: 'gpt-a' }),
    })
    await expect(sameDefault.spawnTool.execute({
      description: 'd', prompt: 'p',
    }, makeExec(parent, selectableNative))).resolves.toBe('started subagent child')
    expect(nestedArguments(sameDefault.execute)).toEqual({ description: 'd', prompt: 'p' })
  })

  it('refuses to force the parent route past DSH when DSH does not allow explicit selection', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule() }, { dshA: false })
    const h = setup(c, {
      defaultRoute: () => ({ provider: 'neartoken', model: 'gpt-b' }),
      allowedRoutes: () => [],
    })
    await expect(h.spawnTool.execute({
      description: 'd', prompt: 'p',
    }, makeExec(parentAgent('gpt-a'), selectableNative))).rejects.toThrow(/DSH routes implicit delegation/)
    expect(h.execute).not.toHaveBeenCalled()
  })

  it('pins the parent route while DSH model selection is disabled, because DSH allows naming the parent route', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule() }, { dshA: false })
    const h = setup(c, {
      defaultRoute: () => ({ provider: 'neartoken', model: 'gpt-b' }),
      allowedRoutes: () => undefined,
    })
    await expect(h.spawnTool.execute({
      description: 'd', prompt: 'p',
    }, makeExec(parentAgent('gpt-a'), selectableNative))).resolves.toBe('started subagent child')
    expect(nestedArguments(h.execute)).toEqual({
      description: 'd', prompt: 'p', provider: 'neartoken', model: 'gpt-a',
    })
  })

  it('allows a parent-route effort override on a DSH-locked or permissive parent but never bypasses DSH restrictions', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule({
        selectable: false, sameModel: 'inherit', groupRef: '#9', effort: '', efforts: ['high'],
      }),
    }, { dshA: false })
    const parent = parentAgent('gpt-a')
    const locked = setup(c, { allowedRoutes: () => undefined, defaultRoute: () => undefined })
    await expect(locked.spawnTool.execute({
      description: 'd', prompt: 'p', reasoning_effort: 'high',
    }, makeExec(parent, selectableNative))).resolves.toBe('started subagent child')
    expect(nestedArguments(locked.execute)).toEqual({
      description: 'd', prompt: 'p', provider: 'neartoken', model: 'gpt-a', reasoning_effort: 'high',
    })

    const restricted = setup(c, { allowedRoutes: () => [], defaultRoute: () => undefined })
    await expect(restricted.spawnTool.execute({
      description: 'd', prompt: 'p', reasoning_effort: 'high',
    }, makeExec(parent, selectableNative))).rejects.toThrow(/DSH does not allow selecting "gpt-a"/)
    expect(restricted.execute).not.toHaveBeenCalled()
  })

  it('does not advertise or attempt a reasoning effort override when the native tool lacks route fields', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule({
        selectable: true, sameModel: 'inherit', groupRef: '#9', effort: '', efforts: ['high'],
      }),
    })
    const h = setup(c, { allowedRoutes: () => [{ provider: 'neartoken', model: 'gpt-a' }] })
    const parent = parentAgent('gpt-a')
    const detail = JSON.parse(String(await h.optionsTool.execute(
      { model: 'gpt-a' }, makeExec(parent, lockedNative),
    )) as string)
    expect(detail.reasoning_efforts).toEqual([])
    await expect(h.spawnTool.execute({
      description: 'd', prompt: 'p', reasoning_effort: 'high',
    }, makeExec(parent, lockedNative))).rejects.toThrow(/cannot apply a reasoning effort override/)
    expect(h.execute).not.toHaveBeenCalled()
    await expect(h.spawnTool.execute({
      description: 'd', prompt: 'p',
    }, makeExec(parent, lockedNative))).resolves.toBe('started subagent child')
    expect(nestedArguments(h.execute)).toEqual({ description: 'd', prompt: 'p' })
  })

  it('treats empty-string optional arguments as omitted', async () => {
    const h = setup(makeCatalog({ 'gpt-a': makeRule() }))
    await expect(h.spawnTool.execute({
      description: 'd', prompt: 'p', model: '', group: '', reasoning_effort: '',
    }, makeExec(parentAgent('gpt-a'), selectableNative))).resolves.toBe('started subagent child')
    expect(nestedArguments(h.execute)).toEqual({ description: 'd', prompt: 'p' })
  })

  it('renders live routing guidance with the exact group refs, ratios, and allowed efforts', () => {
    const catalog = makeCatalog({
      'deepseek-flash': makeRule({
        selectable: true, groupRef: '#15', effort: 'max',
        groups: ['#15', '#38'], efforts: ['max', 'high'],
      }),
    })
    catalog.models = [{
      model: 'deepseek-flash', efforts: ['max', 'high'], dshAllowed: true,
      groups: [
        { ref: '#15', name: '[满血][官Key] DeepSeek', ratio: 0.65 },
        { ref: '#16', name: '[低价] DeepSeek', ratio: 0.28 },
        { ref: '#38', name: '[低价][满血] DeepSeek 1214', ratio: 0.5 },
      ],
    }]
    const guide = renderSubagentGuidance(catalog)
    expect(guide).toContain('# NearToken subagent routing')
    expect(guide).toContain('await tools.subagent({')
    expect(guide).toContain('provider: "neartoken"')
    expect(guide).toContain('`group`')
    expect(guide).toContain('ratio')
    expect(guide).toContain('- `deepseek-flash`')
    expect(guide).toContain('defaults: group "#15", service_tier "default", reasoning_effort "max"')
    expect(guide).toContain('`#15` (ratio 0.65, "[满血][官Key] DeepSeek")')
    expect(guide).toContain('`#38` (ratio 0.5, "[低价][满血] DeepSeek 1214")')
    expect(guide).toContain('reasoning_effort `max`, `high`')
    expect(guide).not.toContain('#16')
    expect(guide).not.toContain('[低价] DeepSeek"')
  })

  it('omits disabled, unselectable, and DSH-restricted routes from guidance', () => {
    const catalog = makeCatalog({
      'gpt-a': makeRule({ selectable: false }),
      'gpt-b': makeRule({ selectable: true, groupRef: '#5' }),
      'glm-5': makeRule({ selectable: true, groupRef: '#3' }),
    }, { dshB: false })
    const guide = renderSubagentGuidance(catalog)
    expect(guide).toContain('- `glm-5`')
    expect(guide).not.toContain('gpt-a')
    expect(guide).not.toContain('gpt-b')
    expect(guide).toContain('allowed overrides: none; use the defaults')
    expect(guide).toContain('reasoning_effort (adapter default)')
    expect(renderSubagentGuidance(makeCatalog({}, { enabled: false }))).toBe('')
    const none = renderSubagentGuidance(makeCatalog({ 'gpt-a': makeRule({ selectable: false }) }))
    expect(none).toContain('No NearToken child route is currently authorized')
  })

  it('lists only the permitted GPT service tiers and reasoning efforts', () => {
    const catalog = makeCatalog({
      'gpt-b': makeRule({
        selectable: true, groupRef: '#5', tier: 'fast', groups: ['#5'],
        tiers: ['fast', 'ultrafast'], efforts: ['low'],
      }),
    })
    const guide = renderSubagentGuidance(catalog)
    expect(guide).toContain('service_tier `fast`, `ultrafast`')
    expect(guide).toContain('reasoning_effort `low`')
    expect(guide).not.toContain('`medium`')
  })

  it('names the allowed refs, ratios, tiers, and efforts when rejecting overrides', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule({
        selectable: false, sameModel: 'inherit', groupRef: '#9', tier: 'default', effort: '',
        groups: ['#2'], tiers: ['fast'], efforts: ['high'],
      }),
    })
    const h = setup(c)
    const exec = makeExec(parentAgent('gpt-a'), selectableNative)
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', group: '#9' }, exec)).rejects.toThrow(/#2 \(ratio 2\)/)
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', service_tier: 'ultrafast' }, exec)).rejects.toThrow(/Allowed service tiers: fast/)
    await expect(h.spawnTool.execute({ description: 'd', prompt: 'p', reasoning_effort: 'low' }, exec)).rejects.toThrow(/Allowed reasoning efforts: high/)
    expect(h.execute).not.toHaveBeenCalled()
  })
})
