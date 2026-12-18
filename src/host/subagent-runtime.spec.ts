/**
 * The child lifecycle guard: creation-time inheritance and authorization,
 * dispatch-time recheck against the live catalog and permissions, strict
 * snapshot restoration, and the short-circuit when the feature is disabled.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { symbols, type Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { ChildRoute, SubagentCatalog, SubagentRule } from '../protocol.ts'
import type { GroupChoice } from './chat-select.ts'
import { expandRoutes, parsePricing } from './pricing.ts'
import { NearTokenSessionPreferences } from './session-preference.ts'
import { currentChildRequest, withChildRequest } from './subagent-handoff.ts'
import { observeSubagentActivations, recordedChildRoute, registerSubagentRuntime, unavailableChildGuard } from './subagent-runtime.ts'
import { buildChildCatalog, resolveInheritedGroupRef } from './subagent-settings.ts'

type Handler = (...args: any[]) => any
type Handlers = Record<string, Handler>

interface AgentState {
  id: string
  origin?: 'subagent' | 'side' | 'rewind'
  parentSession?: string
  selection: ModelSelection
  selections: ModelSelection[]
}

interface HarnessOptions {
  home?: string
  maxSessions?: number
  withoutSubagents?: boolean
  resolveInheritedGroup?: (model: string, choice: GroupChoice | undefined) => string | undefined | Promise<string | undefined>
}

function selection(provider: string, model: string, effort?: string): ModelSelection {
  return {
    provider, model,
    ...(effort ? { reasoningEffort: effort as NonNullable<ModelSelection['reasoningEffort']> } : {}),
  }
}

function fakeAgent(state: AgentState): Agent {
  return {
    id: state.id,
    session: {
      header: {
        ...(state.origin !== undefined ? { origin: state.origin } : {}),
        ...(state.parentSession !== undefined ? { parentSession: state.parentSession } : {}),
      },
    },
    model: {
      current: () => state.selection,
      select: (next: ModelSelection) => {
        state.selection = { ...next }
        state.selections.push({ ...next })
      },
    },
  } as unknown as Agent
}

function addAgent(map: Map<string, Agent>, state: AgentState): { agent: Agent; state: AgentState } {
  const agent = fakeAgent(state)
  map.set(state.id, agent)
  return { agent, state }
}

function childState(id: string, parentSession: string, model = 'gpt-a', effort?: string): AgentState {
  return {
    id, origin: 'subagent', parentSession,
    selection: selection('neartoken', model, effort),
    selections: [],
  }
}

function rootState(id: string, model = 'gpt-a', effort?: string): AgentState {
  return { id, selection: selection('neartoken', model, effort), selections: [] }
}

function makeRule(patch: Partial<SubagentRule> = {}): SubagentRule {
  return {
    selectable: true, sameModel: 'inherit', groupRef: '#9', tier: 'default', effort: '',
    groups: [], tiers: [], efforts: [], ...patch,
  }
}

interface CatalogOptions {
  enabled?: boolean
  dshA?: boolean
  dshB?: boolean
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
    ],
  }
}

// Test-only fallback for the synthetic groups above. The inheritance regression
// below uses the production catalog builder and full-route resolver.
function resolveListedGroupRef(
  groups: SubagentCatalog['models'][number]['groups'], choice: GroupChoice | undefined,
): string | undefined {
  const first = groups[0]
  if (first === undefined) return undefined
  if (choice?.ref !== undefined) {
    const byRef = groups.find(group => group.ref === choice.ref)
    if (byRef !== undefined) return byRef.ref
  }
  return (groups.find(group => group.name === choice?.value) ?? first).ref
}

function harness(catalog: SubagentCatalog, options: HarnessOptions = {}) {
  const handlers: Handlers = {}
  const agents = new Map<string, Agent>()
  const sessions = new Map<string, { header: { origin?: string } }>()
  const disposers: (() => void)[] = []
  let activation: (() => Promise<unknown>) | undefined
  const startActivation = async (_spec: {
    parent?: Agent
    agentOptions?: { provider?: string; model?: string }
  }): Promise<unknown> => {
    if (!activation) throw new Error('No activation body in test service')
    return await activation()
  }
  const originalStartActivation = startActivation
  const rawSubagents = { startActivation }
  // Cordis hands callers a traceable proxy whose method reads are bound afresh.
  const subagents = new Proxy(rawSubagents, {
    get(target, property) {
      if (property === symbols.original) return target
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  let current = catalog
  const ctx = {
    on(name: string, listener: Handler) {
      handlers[name] = listener
      return () => {}
    },
    agents: { get: (id: string) => agents.get(id) },
    sessions: { get: (id: string) => sessions.get(id) },
    get: (name: string) => name === 'subagents' && !options.withoutSubagents ? subagents : undefined,
    effect(factory: () => () => void) {
      const dispose = factory()
      disposers.push(dispose)
      return dispose
    },
  } as unknown as Context
  const preferences = new NearTokenSessionPreferences({ home: () => options.home })
  const tiers = new NearTokenSessionPreferences({ home: () => options.home, file: 'tiers.json' })
  const snapshots = new NearTokenSessionPreferences({ home: () => options.home, file: 'snapshots.json', maxSessions: options.maxSessions })
  observeSubagentActivations(ctx)
  const route = registerSubagentRuntime(ctx, {
    settings: () => current.settings,
    catalog: async () => current,
    preferences,
    tiers,
    snapshots,
    resolveInheritedGroup: options.resolveInheritedGroup ?? ((model, choice) =>
      resolveListedGroupRef(current.models.find(entry => entry.model === model)?.groups ?? [], choice)),
  })
  return {
    handlers, agents, sessions, preferences, tiers, snapshots, route, disposers,
    originalStartActivation, subagents, rawSubagents,
    async activate(agent: Agent, agentOptions?: { provider?: string; model?: string }): Promise<unknown> {
      const previous = activation
      activation = () => handlers['agent/created']!({ agent, source: 'startup' })
      try {
        return await subagents.startActivation({
          parent: agents.get(agent.session.header.parentSession!),
          ...(agentOptions ? { agentOptions } : {}),
        })
      } finally {
        activation = previous
      }
    },
    get catalog() { return current },
  }
}

async function created(h: ReturnType<typeof harness>, agent: Agent, source: 'startup' | 'resume' = 'startup', direct?: { args: unknown; parent: string }): Promise<unknown> {
  if (direct === undefined) {
    if (source === 'startup') return await h.activate(agent)
    return await h.handlers['agent/created']!({ agent, source })
  }
  return await h.handlers['tools/execute']!(
    { agent: h.agents.get(direct.parent), name: 'subagent', definition: DELEGATION, arguments: direct.args },
    async () => {
      await h.handlers['agent/created']!({ agent, source })
      return { isError: false }
    },
  )
}

const DELEGATION = {
  name: 'subagent',
  parameters: {
    type: 'object',
    properties: {
      description: { type: 'string' }, prompt: { type: 'string' },
      provider: { type: 'string' }, model: { type: 'string' }, reasoning_effort: { type: 'string' },
    },
  },
  output: { schema: { type: 'object', properties: { kind: { const: 'activation' } } } },
}

describe('registerSubagentRuntime', () => {
  it('keeps lifecycle and dispatch guards when the optional subagents service is absent', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule({ selectable: true }) })
    const h = harness(c, { withoutSubagents: true })
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Cheap', '#9')
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a'))
    await created(h, child.agent)
    await expect(h.route('child-1', 'gpt-a')).resolves.toEqual({
      model: 'gpt-a', groupRef: '#9', tier: 'default', effort: 'high',
    })
    expect(h.rawSubagents.startActivation).toBe(h.originalStartActivation)
  })

  it('inherits the live parent group, tier and effort on the same model even when DSH forbids explicit selection', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule({ selectable: false }) }, { dshA: false })
    const h = harness(c)
    const parent = addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    await h.tiers.set('parent', 'fast')
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a'))
    await created(h, child.agent)
    const expected: ChildRoute = { model: 'gpt-a', groupRef: '#2', tier: 'fast', effort: 'high' }
    await expect(h.route('child-1', 'gpt-a')).resolves.toEqual(expected)
    expect(child.state.selections).toEqual([{ provider: 'neartoken', model: 'gpt-a', reasoningEffort: 'high' }])
    expect(JSON.parse(h.snapshots.peek('child-1')!)).toMatchObject({ route: expected, explicitModel: false })
    await expect(h.route('parent', 'gpt-a')).resolves.toBeUndefined()
    await expect(h.route('missing', 'gpt-a')).resolves.toBeUndefined()
    await expect(h.route('child-1', 'gpt-b')).rejects.toThrow(/No approved child route/)
    await expect(h.route('child-1', 'gpt-a::group')).rejects.toThrow(/No approved child route/)
    expect(parent.state.selections).toEqual([])
  })

  it('uses configured defaults for sameModel defaults and keeps explicit selection behind every permission', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule({ selectable: false, sameModel: 'defaults', groupRef: '#9', tier: 'ultrafast', effort: 'low' }),
    }, { dshA: false })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    await h.tiers.set('parent', 'fast')
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a'))
    await created(h, child.agent)
    await expect(h.route('child-1', 'gpt-a')).resolves.toEqual({ model: 'gpt-a', groupRef: '#9', tier: 'ultrafast', effort: 'low' })
    expect(child.state.selections).toEqual([{ provider: 'neartoken', model: 'gpt-a', reasoningEffort: 'low' }])

    const explicitChild = addAgent(h.agents, childState('child-2', 'parent', 'gpt-a', 'low'))
    await expect(created(h, explicitChild.agent, 'startup', {
      args: { provider: 'neartoken', model: 'gpt-a' },
      parent: 'parent',
    })).rejects.toThrow(/Explicit selection/)
    expect(h.snapshots.peek('child-2')).toBeUndefined()
    expect(explicitChild.state.selections).toEqual([])
  })

  it('requires explicit workflow model requests to be authorized and fails closed on unknown startup provenance', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule({ selectable: false, sameModel: 'inherit', groups: ['#2'] }),
    }, { dshA: false })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    await h.tiers.set('parent', 'fast')

    // Omitting provider/model remains native inheritance, independent of selectability.
    const inherited = addAgent(h.agents, childState('child-inherited', 'parent', 'gpt-a', 'high'))
    await expect(h.activate(inherited.agent)).resolves.toBeUndefined()
    await expect(h.route('child-inherited', 'gpt-a')).resolves.toEqual({
      model: 'gpt-a', groupRef: '#2', tier: 'fast', effort: 'high',
    })

    // Naming the same model (or just the provider) is an explicit request.
    for (const [id, agentOptions] of [
      ['child-explicit-route', { provider: 'neartoken', model: 'gpt-a' }],
      ['child-explicit-provider', { provider: 'neartoken' }],
    ] as const) {
      const denied = addAgent(h.agents, childState(id, 'parent', 'gpt-a'))
      await expect(h.activate(denied.agent, agentOptions)).rejects.toThrow(/Explicit selection/)
      expect(h.snapshots.peek(id)).toBeUndefined()
      expect(denied.state.selections).toEqual([])
    }

    // Authorization requires both NearToken's selectable rule and DSH's allowlist.
    c.settings.models['gpt-a'].selectable = true
    const dshDenied = addAgent(h.agents, childState('child-dsh-denied', 'parent', 'gpt-a'))
    await expect(h.activate(dshDenied.agent, { provider: 'neartoken', model: 'gpt-a' })).rejects.toThrow(/Explicit selection/)
    c.models[0].dshAllowed = true
    c.settings.models['gpt-a'].sameModel = 'defaults'
    c.settings.models['gpt-a'].groupRef = '#9'
    c.settings.models['gpt-a'].effort = 'low'
    const allowed = addAgent(h.agents, childState('child-allowed', 'parent', 'gpt-a', 'low'))
    await expect(h.activate(allowed.agent, { model: 'gpt-a' })).resolves.toBeUndefined()
    await expect(h.route('child-allowed', 'gpt-a')).resolves.toEqual({
      model: 'gpt-a', groupRef: '#9', tier: 'default', effort: 'low',
    })

    // A startup with neither a native request nor an observed activation is never trusted as inheritance.
    const unknown = addAgent(h.agents, childState('child-unknown', 'parent', 'gpt-a'))
    c.settings.models['gpt-a'].selectable = false
    await expect(h.handlers['agent/created']!({ agent: unknown.agent, source: 'startup' })).rejects.toThrow(/Explicit selection/)
    expect(h.snapshots.peek('child-unknown')).toBeUndefined()

    expect(h.rawSubagents.startActivation).not.toBe(h.originalStartActivation)
    for (const dispose of h.disposers) dispose()
    expect(h.rawSubagents.startActivation).toBe(h.originalStartActivation)
  })

  it('rejects a cross-model child without configured defaults and never falls back to a parent group', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule(),
      'gpt-b': makeRule({ groupRef: '', selectable: true }),
    })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    await h.tiers.set('parent', 'fast')
    const child = addAgent(h.agents, childState('child-b', 'parent', 'gpt-b', 'medium'))
    await expect(created(h, child.agent, 'startup', {
      args: { provider: 'neartoken', model: 'gpt-b' },
      parent: 'parent',
    })).rejects.toThrow(/No billing group configured for "gpt-b"/)
    expect(h.snapshots.peek('child-b')).toBeUndefined()
    expect(child.state.selections).toEqual([])

    const missingRule = harness(makeCatalog({ 'gpt-a': makeRule() }))
    addAgent(missingRule.agents, rootState('parent', 'gpt-a', 'high'))
    const child2 = addAgent(missingRule.agents, childState('child-b2', 'parent', 'gpt-b'))
    await expect(created(missingRule, child2.agent, 'startup', {
      args: { provider: 'neartoken', model: 'gpt-b' },
      parent: 'parent',
    })).rejects.toThrow(/Explicit selection/)
    expect(missingRule.snapshots.peek('child-b2')).toBeUndefined()
  })

  it('routes a permitted different model through its own configured defaults', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule(),
      'gpt-b': makeRule({ selectable: true, groupRef: '#5', tier: 'default', effort: 'medium', groups: ['#5'] }),
    })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    await h.tiers.set('parent', 'fast')
    const child = addAgent(h.agents, childState('child-b', 'parent', 'gpt-b'))
    await expect(created(h, child.agent, 'startup', {
      args: { provider: 'neartoken', model: 'gpt-b' },
      parent: 'parent',
    })).resolves.toEqual({ isError: false })
    const expected: ChildRoute = { model: 'gpt-b', groupRef: '#5', tier: 'default', effort: 'medium' }
    await expect(h.route('child-b', 'gpt-b')).resolves.toEqual(expected)
    expect(child.state.selections).toEqual([{ provider: 'neartoken', model: 'gpt-b', reasoningEffort: 'medium' }])
  })

  it('treats a child route that differs from the parent without a handoff as explicit, never implicit inheritance', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule(),
      'gpt-b': makeRule({ selectable: false, groupRef: '#5', tier: 'default', effort: 'medium' }),
    })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    const drifted = addAgent(h.agents, childState('child-drift', 'parent', 'gpt-b'))
    await expect(created(h, drifted.agent, 'startup', { args: {}, parent: 'parent' })).rejects.toThrow(/Explicit selection/)
    expect(h.snapshots.peek('child-drift')).toBeUndefined()
    expect(drifted.state.selections).toEqual([])

    // Once the user explicitly authorizes that model, the checked route uses the target defaults.
    c.settings.models['gpt-b'].selectable = true
    const allowed = addAgent(h.agents, childState('child-allowed', 'parent', 'gpt-b'))
    await expect(created(h, allowed.agent, 'startup', { args: {}, parent: 'parent' })).resolves.toEqual({ isError: false })
    await expect(h.route('child-allowed', 'gpt-b')).resolves.toEqual({ model: 'gpt-b', groupRef: '#5', tier: 'default', effort: 'medium' })
  })

  it('rejects a stale saved child group while resolving a new child through the adapter fallback order', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule() })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a'))
    await h.preferences.set('parent', 'Premium', '#2')
    await h.tiers.set('parent', 'fast')
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a'))
    await created(h, child.agent)
    await expect(h.route('child-1', 'gpt-a')).resolves.toEqual({ model: 'gpt-a', groupRef: '#2', tier: 'fast', effort: '' })

    c.models[0].groups = c.models[0].groups.filter(group => group.ref !== '#2')
    await expect(h.route('child-1', 'gpt-a')).rejects.toThrow(/unavailable/)
    const child2 = addAgent(h.agents, childState('child-2', 'parent', 'gpt-a'))
    await created(h, child2.agent)
    await expect(h.route('child-2', 'gpt-a')).resolves.toEqual({
      model: 'gpt-a', groupRef: '#9', tier: 'fast', effort: '',
    })
    c.models[0].groups = []
    const child3 = addAgent(h.agents, childState('child-3', 'parent', 'gpt-a'))
    await expect(created(h, child3.agent)).rejects.toThrow(/Select a valid billing group/)
    expect(h.snapshots.peek('child-3')).toBeUndefined()
  })

  it('rejects a resumed child whose selected model differs from its saved snapshot', async () => {
    const home = await mkdtemp(join(tmpdir(), 'neartoken-child-model-'))
    try {
      const c = makeCatalog({
        'gpt-a': makeRule(),
        'gpt-b': makeRule({ selectable: true, groupRef: '#5', groups: ['#5'] }),
      })
      const first = harness(c, { home })
      addAgent(first.agents, rootState('parent', 'gpt-a', 'high'))
      await first.preferences.set('parent', 'Premium', '#2')
      const child = addAgent(first.agents, childState('child-1', 'parent', 'gpt-a', 'high'))
      await created(first, child.agent)
      const saved = first.snapshots.peek('child-1')
      expect(saved).toBeDefined()

      const second = harness(c, { home })
      const resumed = addAgent(second.agents, childState('child-1', 'parent', 'gpt-b'))
      await expect(created(second, resumed.agent, 'resume')).rejects.toThrow(/selected model/)
      expect(second.snapshots.peek('child-1')).toBe(saved)
      expect(resumed.state.selections).toEqual([])
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('rejects effort drift on pre-step and rechecks saved effort choices against the live catalog', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule({ efforts: ['high'] }) })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    await h.tiers.set('parent', 'fast')
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a', 'high'))
    await created(h, child.agent)
    const next = async () => ({ kind: 'allow' as const })
    await expect(h.handlers['agent/pre-step']!({ agent: child.agent, modelSelection: selection('neartoken', 'gpt-a', 'high') }, next)).resolves.toEqual({ kind: 'allow' })
    await expect(h.handlers['agent/pre-step']!({ agent: child.agent, modelSelection: selection('neartoken', 'gpt-a', 'low') }, next)).rejects.toThrow(/effort/)

    c.models[0].efforts = c.models[0].efforts.filter(effort => effort !== 'high')
    await expect(h.route('child-1', 'gpt-a')).rejects.toThrow(/reasoning effort/)
    await expect(h.handlers['agent/pre-step']!({ agent: child.agent, modelSelection: selection('neartoken', 'gpt-a', 'high') }, next)).rejects.toThrow(/reasoning effort/)

    // A non-NearToken selection step is not this provider's request.
    await expect(h.handlers['agent/pre-step']!({
      agent: child.agent, modelSelection: selection('other', 'gpt-a', 'high'),
    }, next)).resolves.toEqual({ kind: 'allow' })
  })

  it('restores a persisted snapshot across a restart and rejects a resumed child that has none', async () => {
    const home = await mkdtemp(join(tmpdir(), 'neartoken-child-'))
    try {
      const c = makeCatalog({ 'gpt-a': makeRule() })
      const first = harness(c, { home })
      addAgent(first.agents, rootState('parent', 'gpt-a', 'high'))
      await first.preferences.set('parent', 'Premium', '#2')
      await first.tiers.set('parent', 'fast')
      const child = addAgent(first.agents, childState('child-1', 'parent', 'gpt-a', 'high'))
      await created(first, child.agent)
      const expected: ChildRoute = { model: 'gpt-a', groupRef: '#2', tier: 'fast', effort: 'high' }
      await expect(first.route('child-1', 'gpt-a')).resolves.toEqual(expected)

      const second = harness(c, { home })
      const resumed = addAgent(second.agents, childState('child-1', 'parent', 'gpt-a', 'high'))
      await expect(created(second, resumed.agent, 'resume')).resolves.toBeUndefined()
      await expect(second.route('child-1', 'gpt-a')).resolves.toEqual(expected)
      expect(resumed.state.selections).toEqual([])

      addAgent(second.agents, rootState('parent', 'gpt-a', 'high'))
      await second.preferences.set('parent', 'Premium', '#2')
      await second.tiers.set('parent', 'fast')
      const missing = addAgent(second.agents, childState('child-missing', 'parent', 'gpt-a', 'high'))
      await expect(created(second, missing.agent, 'resume')).rejects.toThrow(/No saved child routing preferences/)
      expect(second.snapshots.peek('child-missing')).toBeUndefined()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('rejects corrupt saved snapshots fail-closed', async () => {
    const home = await mkdtemp(join(tmpdir(), 'neartoken-child-bad-'))
    try {
      await writeFile(join(home, 'snapshots.json'), JSON.stringify({
        version: 1,
        sessions: [{ session: 'child-bad', value: 'not-json', at: 1 }],
      }))
      const h = harness(makeCatalog({ 'gpt-a': makeRule() }), { home })
      addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
      const child = addAgent(h.agents, childState('child-bad', 'parent', 'gpt-a', 'high'))
      await expect(created(h, child.agent, 'resume')).rejects.toThrow(/Invalid saved child routing preferences/)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('rechecks saved overrides against live permissions on dispatch and pre-step', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule({ selectable: false, sameModel: 'inherit', groups: ['#2'] }),
    })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a'))
    await h.preferences.set('parent', 'Cheap', '#9')
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a'))
    await withChildRequest('parent', {
      targetModel: 'gpt-a', overrides: { groupRef: '#2' }, explicitModel: false,
    }, async () => {
      await created(h, child.agent)
      return undefined
    })
    const expected: ChildRoute = { model: 'gpt-a', groupRef: '#2', tier: 'default', effort: '' }
    await expect(h.route('child-1', 'gpt-a')).resolves.toEqual(expected)

    c.settings.models['gpt-a'].groups = []
    await expect(h.route('child-1', 'gpt-a')).rejects.toThrow(/not allowed/)
    const next = async () => ({ kind: 'allow' as const })
    await expect(h.handlers['agent/pre-step']!({ agent: child.agent, modelSelection: selection('neartoken', 'gpt-a') }, next)).rejects.toThrow(/not allowed/)
  })

  it('rejects a saved child once configured defaults diverge from its approved route', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule({ selectable: false, sameModel: 'defaults', groupRef: '#9', tier: 'default', effort: '' }),
    })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a'))
    await created(h, child.agent)
    await expect(h.route('child-1', 'gpt-a')).resolves.toEqual({ model: 'gpt-a', groupRef: '#9', tier: 'default', effort: '' })

    c.settings.models['gpt-a'].groupRef = '#2'
    await expect(h.route('child-1', 'gpt-a')).rejects.toThrow(/defaults changed/)
    const next = async () => ({ kind: 'allow' as const })
    await expect(h.handlers['agent/pre-step']!({ agent: child.agent, modelSelection: selection('neartoken', 'gpt-a') }, next)).rejects.toThrow(/defaults changed/)
  })

  it('makes a grandchild inherit its verified subagent parent route', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule({ selectable: false }) }, { dshA: false })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    await h.tiers.set('parent', 'fast')
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a', 'high'))
    await created(h, child.agent)
    const grandchild = addAgent(h.agents, childState('grandchild', 'child-1', 'gpt-a', 'high'))
    await created(h, grandchild.agent)
    const expected: ChildRoute = { model: 'gpt-a', groupRef: '#2', tier: 'fast', effort: 'high' }
    await expect(h.route('grandchild', 'gpt-a')).resolves.toEqual(expected)
    await expect(h.route('child-1', 'gpt-a')).resolves.toEqual(expected)
  })

  it('short-circuits while disabled, and refuses to retrofit a snapshot once enabled', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule() }, { enabled: false })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a', 'high'))
    await created(h, child.agent)
    expect(h.snapshots.peek('child-1')).toBeUndefined()
    await expect(h.route('child-1', 'gpt-b')).resolves.toBeUndefined()
    await expect(h.route('parent', 'gpt-a')).resolves.toBeUndefined()
    const next = async () => ({ kind: 'allow' as const })
    await expect(h.handlers['agent/pre-step']!({ agent: child.agent, modelSelection: selection('neartoken', 'gpt-a', 'low') }, next)).resolves.toEqual({ kind: 'allow' })
    await withChildRequest('parent', {
      targetModel: 'gpt-b', overrides: { groupRef: '#2' }, explicitModel: true,
    }, async () => {
      await expect(created(h, child.agent)).resolves.toBeUndefined()
      currentChildRequest('parent', 'child-1')
      return undefined
    })
    expect(h.snapshots.peek('child-1')).toBeUndefined()

    c.settings.enabled = true
    await expect(h.handlers['agent/pre-step']!({ agent: child.agent, modelSelection: selection('neartoken', 'gpt-a', 'high') }, next)).rejects.toThrow(/No saved child routing preferences/)
    await expect(h.route('child-1', 'gpt-a')).rejects.toThrow(/No approved child route/)
  })

  it('refuses adapter routing for a subagent without an active agent or approved route', async () => {
    const h = harness(makeCatalog({ 'gpt-a': makeRule() }))
    h.sessions.set('ghost', { header: { origin: 'subagent' } })
    await expect(h.route('ghost', 'gpt-a')).rejects.toThrow(/Child has no active agent/)
    addAgent(h.agents, { ...childState('orphan', 'parent', 'gpt-a'), selections: [] })
    await expect(h.route('orphan', 'gpt-a')).rejects.toThrow(/No approved child route/)
  })

  it('never treats the effort DSH placed on a same-model child as an explicit override', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule({ selectable: false, sameModel: 'inherit', efforts: [] }) })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a', 'low'))
    await created(h, child.agent)
    await expect(h.route('child-1', 'gpt-a')).resolves.toEqual({
      model: 'gpt-a', groupRef: '#2', tier: 'default', effort: 'high',
    })
    expect(child.state.selections).toEqual([{ provider: 'neartoken', model: 'gpt-a', reasoningEffort: 'high' }])
  })

  it('treats empty-string route arguments as omitted, matching DSH parsing', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule({ selectable: false, sameModel: 'inherit', efforts: [] }) })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a'))
    await expect(created(h, child.agent, 'startup', {
      args: { provider: '', model: '', reasoning_effort: '' }, parent: 'parent',
    })).resolves.toEqual({ isError: false })
    await expect(h.route('child-1', 'gpt-a')).resolves.toEqual({
      model: 'gpt-a', groupRef: '#2', tier: 'default', effort: 'high',
    })
  })

  it('resolves an inherited parent group with the same ref, legacy-name, first-group order as regular chats', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule({ selectable: false }) })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    // A stale ref falls through to the matching legacy name, just like the adapter.
    await h.preferences.set('parent', 'Cheap', '#99')
    const named = addAgent(h.agents, childState('child-named', 'parent', 'gpt-a'))
    await created(h, named.agent)
    await expect(h.route('child-named', 'gpt-a')).resolves.toMatchObject({ groupRef: '#9' })

    // No stored choice uses the catalog's first group.
    addAgent(h.agents, rootState('parent-2', 'gpt-a'))
    const first = addAgent(h.agents, childState('child-first', 'parent-2', 'gpt-a'))
    await created(h, first.agent)
    await expect(h.route('child-first', 'gpt-a')).resolves.toMatchObject({ groupRef: '#2' })
  })

  it('inherits through the production resolver and rejects a ref-less legacy parent offering', async () => {
    const fullRoutes = expandRoutes(parsePricing({
      data: [{ model_name: 'gpt-a', enable_groups: ['basic', 'premium', 'legacy'], reasoning_levels: ['low'] }],
      group_refs: { basic: '#1', premium: '#8' },
      group_ratio: { premium: 0.25 },
    }))
    const c = buildChildCatalog({
      enabled: true,
      models: { 'gpt-a': makeRule({ selectable: false, sameModel: 'inherit', groupRef: '#1' }) },
    }, fullRoutes, ['gpt-a'], {}, {
      allowedRoutes: () => [{ provider: 'neartoken', model: 'gpt-a' }],
    })
    // The editor catalog hides the ref-less legacy group, but the full catalog
    // used for routing still contains it ahead of the inherited child's check.
    expect(c.models[0]).toMatchObject({ model: 'gpt-a', dshAllowed: true })
    expect(c.models[0]!.groups.map(group => group.ref)).toEqual(['#1', '#8'])
    expect(fullRoutes.filter(route => route.model === 'gpt-a').map(route => [route.group, route.groupRef]))
      .toEqual([['basic', '#1'], ['premium', '#8'], ['legacy', undefined]])

    const h = harness(c, {
      resolveInheritedGroup: (model, choice) => resolveInheritedGroupRef(fullRoutes, ['gpt-a'], model, choice),
    })
    addAgent(h.agents, rootState('parent', 'gpt-a', 'low'))
    await h.preferences.set('parent', 'legacy')
    const child = addAgent(h.agents, childState('child-legacy', 'parent', 'gpt-a'))
    await expect(created(h, child.agent)).rejects.toThrow(/Select a valid billing group/)
    expect(h.snapshots.peek('child-legacy')).toBeUndefined()

    // A referenced offering named by the parent resolves to that real group.
    await h.preferences.set('parent', 'premium', '#99')
    const referenced = addAgent(h.agents, childState('child-referenced', 'parent', 'gpt-a'))
    await created(h, referenced.agent)
    await expect(h.route('child-referenced', 'gpt-a')).resolves.toMatchObject({ groupRef: '#8', effort: 'low' })
  })

  it('captures explicit delegation arguments by activation schema, not by tool name', async () => {
    const c = makeCatalog({ 'gpt-a': makeRule({ selectable: false }) })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    const next = async () => ({ isError: false })

    const renamed = { ...DELEGATION, name: 'delegate' }
    const explicit = addAgent(h.agents, childState('child-explicit', 'parent', 'gpt-a'))
    await expect(h.handlers['tools/execute']!({
      agent: h.agents.get('parent'), name: 'delegate', definition: renamed,
      arguments: { provider: 'neartoken', model: 'gpt-a' },
    }, async () => {
      await h.handlers['agent/created']!({ agent: explicit.agent, source: 'startup' })
      return next()
    })).rejects.toThrow(/Explicit selection/)

    const unrelatedDefinition = {
      ...DELEGATION,
      output: { schema: { type: 'object', properties: { kind: { const: 'text' } } } },
    }
    const implicit = addAgent(h.agents, childState('child-implicit', 'parent', 'gpt-a'))
    await expect(h.handlers['tools/execute']!({
      agent: h.agents.get('parent'), name: 'subagent', definition: unrelatedDefinition,
      arguments: { provider: 'neartoken', model: 'gpt-a' },
    }, async () => {
      await h.activate(implicit.agent)
      return next()
    })).resolves.toEqual({ isError: false })
  })

  it('applies permitted native group, service tier and effort overrides without the wrapper', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule({
        selectable: true, sameModel: 'defaults', groupRef: '#9', tier: 'default', effort: 'low',
        groups: ['#2'], tiers: ['fast'], efforts: ['high'],
      }),
    })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-b'))
    const child = addAgent(h.agents, childState('child-native', 'parent', 'gpt-a', 'high'))
    await expect(created(h, child.agent, 'startup', {
      parent: 'parent',
      args: { provider: 'neartoken', model: 'gpt-a', group: '#2', service_tier: 'fast', reasoning_effort: 'high' },
    })).resolves.toEqual({ isError: false })
    const expected: ChildRoute = { model: 'gpt-a', groupRef: '#2', tier: 'fast', effort: 'high' }
    await expect(h.route('child-native', 'gpt-a')).resolves.toEqual(expected)
    expect(recordedChildRoute(h.snapshots.peek('child-native'))).toEqual(expected)

    // A native override outside the rule's allowed lists is refused, never
    // silently replaced with the configured default.
    c.settings.models['gpt-a'].groups = []
    const denied = addAgent(h.agents, childState('child-native-denied', 'parent', 'gpt-a', 'high'))
    await expect(created(h, denied.agent, 'startup', {
      parent: 'parent',
      args: { provider: 'neartoken', model: 'gpt-a', group: '#2', reasoning_effort: 'high' },
    })).rejects.toThrow(/Group "#2" is not allowed/)
    expect(h.snapshots.peek('child-native-denied')).toBeUndefined()
  })
})

describe('recordedChildRoute', () => {
  it('returns the route an approved child snapshot recorded, even after the child is gone', async () => {
    const c = makeCatalog({
      'gpt-a': makeRule({ selectable: true, sameModel: 'inherit', groups: ['#2'], efforts: ['high'] }),
    })
    const h = harness(c)
    addAgent(h.agents, rootState('parent', 'gpt-a', 'high'))
    await h.preferences.set('parent', 'Premium', '#2')
    await h.tiers.set('parent', 'fast')
    const child = addAgent(h.agents, childState('child-1', 'parent', 'gpt-a', 'high'))
    await created(h, child.agent)
    const raw = h.snapshots.peek('child-1')
    const expected: ChildRoute = { model: 'gpt-a', groupRef: '#2', tier: 'fast', effort: 'high' }
    expect(recordedChildRoute(raw)).toEqual(expected)

    // The dispatch guard refuses a finished child, but its own window can still
    // report the group and tier it actually used.
    h.agents.delete('child-1')
    h.sessions.set('child-1', { header: { origin: 'subagent' } })
    await expect(h.route('child-1', 'gpt-a')).rejects.toThrow(/no active agent/i)
    expect(recordedChildRoute(raw)).toEqual(expected)
  })

  it('ignores absent, corrupt, and structurally incomplete snapshots', () => {
    expect(recordedChildRoute(undefined)).toBeUndefined()
    expect(recordedChildRoute('{not json')).toBeUndefined()
    expect(recordedChildRoute(JSON.stringify({ route: { model: 'gpt-a', groupRef: '#2', tier: 'default', effort: 'high' } }))).toBeUndefined()
    expect(recordedChildRoute(JSON.stringify({
      route: { model: 'gpt-a', groupRef: '#2', tier: 'default', effort: 'high' },
      overrides: { effort: 'high' }, explicitModel: true,
    }))).toEqual({ model: 'gpt-a', groupRef: '#2', tier: 'default', effort: 'high' })
  })
})

describe('unavailableChildGuard', () => {
  it('routes ordinary conversations and refuses only known NearToken children', async () => {
    const snapshots = new NearTokenSessionPreferences({ home: () => undefined })
    await snapshots.set('saved-child', '{}')
    const headers = new Map([['live-child', { header: { origin: 'subagent' } }]])
    let enabled = true
    let sessions: { get(id: string): { header: { origin?: string } } | undefined } | undefined
    const guard = unavailableChildGuard({ settings: () => ({ enabled, models: {} }), snapshots, sessions: () => sessions })
    await expect(guard('ordinary', 'gpt-a')).resolves.toBeUndefined()
    await expect(guard(undefined, 'gpt-a')).resolves.toBeUndefined()
    await expect(guard('saved-child', 'gpt-a')).rejects.toThrow(/guard is unavailable/)
    await expect(guard('live-child', 'gpt-a')).resolves.toBeUndefined()
    sessions = { get: id => headers.get(id) }
    await expect(guard('live-child', 'gpt-a')).rejects.toThrow(/guard is unavailable/)
    enabled = false
    await expect(guard('saved-child', 'gpt-a')).resolves.toBeUndefined()
  })
})
