/**
 * Lifecycle and dispatch guards for NearToken subagents. A child's approved route
 * is captured in a persisted snapshot and revalidated at creation, before every
 * step and before every adapter request, so revoked permissions or changed
 * defaults cannot be inherited silently.
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { symbols, type Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  isGptModel, isServiceTier, type ChildOverrides, type ChildRoute, type SubagentCatalog, type SubagentSettings,
} from '../protocol.ts'
import type { GroupChoice } from './chat-select.ts'
import { isDelegationDefinition } from './delegation-definition.ts'
import type { NearTokenSessionPreferences } from './session-preference.ts'
import { currentChildRequest } from './subagent-handoff.ts'
import { resolveChildRoute } from './subagent-policy.ts'

interface RuntimeDeps {
  settings: () => SubagentSettings
  catalog: () => Promise<SubagentCatalog>
  preferences: NearTokenSessionPreferences
  tiers: NearTokenSessionPreferences
  snapshots: NearTokenSessionPreferences
  /** Resolve over the full parent catalog, including legacy offerings without a stable ref. */
  resolveInheritedGroup: (model: string, choice: GroupChoice | undefined) => string | undefined | Promise<string | undefined>
}

/** Preserve the inputs as well as the result: a revoked override must not become a default on resume. */
interface Snapshot {
  route: ChildRoute
  parent?: ChildRoute
  overrides: ChildOverrides
  explicitModel: boolean
}

function reject(message: string): never {
  throw new Error(`NearToken: ${message}`)
}

function isRoute(value: unknown): value is ChildRoute {
  if (!value || typeof value !== 'object') return false
  const route = value as Partial<ChildRoute>
  return typeof route.model === 'string' && typeof route.groupRef === 'string'
    && typeof route.tier === 'string' && typeof route.effort === 'string'
}

function restore(raw: string | undefined): Snapshot | undefined {
  if (!raw) return undefined
  let saved: unknown
  try {
    saved = JSON.parse(raw)
  } catch {
    reject('Invalid saved child routing preferences.')
  }
  const snapshot = saved as Partial<Snapshot> | undefined
  if (!snapshot || !isRoute(snapshot.route) || typeof snapshot.explicitModel !== 'boolean'
    || (snapshot.parent !== undefined && !isRoute(snapshot.parent))
    || !snapshot.overrides || typeof snapshot.overrides !== 'object' || Array.isArray(snapshot.overrides)) {
    reject('Invalid saved child routing preferences.')
  }
  const overrides = snapshot.overrides as Record<string, unknown>
  if (Object.entries(overrides).some(([key, value]) => !['groupRef', 'tier', 'effort'].includes(key) || typeof value !== 'string')) {
    reject('Invalid saved child routing preferences.')
  }
  return snapshot as Snapshot
}

/**
 * The route a persisted child snapshot recorded, for read-only display such as
 * the model menu. Unlike the dispatch guard this neither revalidates against
 * live permissions nor requires the child to still be active: it answers what
 * the approved snapshot says, so a child's own window can show the group and
 * tier it actually used. Invalid snapshots stay invisible instead of failing
 * the menu.
 * @param raw - the stored snapshot text from the child-route table.
 * @returns the recorded child route, or undefined when none is usable.
 */
export function recordedChildRoute(raw: string | undefined): ChildRoute | undefined {
  try {
    return restore(raw)?.route
  } catch {
    return undefined
  }
}

function checked(catalog: SubagentCatalog, saved: Snapshot): ChildRoute {
  const { route, parent, overrides, explicitModel } = saved
  const resolved = resolveChildRoute(catalog, route.model, parent, overrides, explicitModel)
  if (resolved.groupRef !== route.groupRef || resolved.tier !== route.tier || resolved.effort !== route.effort) {
    reject('Child routing defaults changed. Start a new child with the current settings.')
  }
  return resolved
}

// Workflow runs create children through startActivation, not the native tool.
// Observe whether that request supplied a route, without changing its result.
const activation = new AsyncLocalStorage<{ parent: string; explicitModel: boolean }>()

/**
 * Observe explicit model requests made through the optional `subagents`
 * service. Only this observation depends on that service: lifecycle guards and
 * the adapter guard stay registered while agents and sessions are available, so
 * unloading or reloading subagent support never fails open a live child.
 *
 * @param ctx - a context carrying the optional `subagents` service.
 */
export function observeSubagentActivations(ctx: Context): void {
  const subagents = typeof ctx.get === 'function'
    ? ctx.get('subagents') as {
      startActivation?: (spec: {
        parent?: Agent
        agentOptions?: { provider?: string; model?: string }
      }) => Promise<unknown>
    } | undefined
    : undefined
  if (subagents && typeof subagents.startActivation === 'function' && typeof ctx.effect === 'function') {
    // ctx.get returns a traceable proxy whose methods are bound on every read.
    // Patch and restore the raw service so disposal compares the same function.
    const raw = ((subagents as unknown as Record<symbol, typeof subagents>)[symbols.original] ?? subagents)
    const original = raw.startActivation
    if (typeof original === 'function') {
      const observed = function (this: unknown, spec: {
        parent?: Agent
        agentOptions?: { provider?: string; model?: string }
      }) {
        const parent = spec.parent
        if (!parent || typeof parent.id !== 'string') return original.call(this, spec)
        const options = spec.agentOptions
        const explicitModel = options?.provider !== undefined || options?.model !== undefined
        return activation.run({ parent: parent.id, explicitModel }, () => original.call(this, spec))
      }
      raw.startActivation = observed
      ctx.effect(() => () => {
        if (raw.startActivation === observed) raw.startActivation = original
      }, 'neartoken: observe subagent model requests')
    }
  }
}

/**
 * The adapter's child guard while the agents and sessions registries are
 * absent. Ordinary conversations route as before; a session known to be a
 * NearToken child, by its saved snapshot or its session header, is refused
 * rather than billed on a route nothing can check.
 *
 * @param deps - current settings, snapshot storage and the optional sessions registry.
 * @returns the adapter's child-route guard.
 */
export function unavailableChildGuard(deps: {
  settings: () => SubagentSettings
  snapshots: NearTokenSessionPreferences
  sessions: () => { get(id: SessionId): { header: { origin?: string } } | undefined } | undefined
}) {
  return async (sessionId: string | undefined, _model: string): Promise<ChildRoute | undefined> => {
    if (!sessionId || !deps.settings().enabled) return undefined
    await deps.snapshots.ensureLoaded()
    const child = deps.snapshots.peek(sessionId) !== undefined
      || deps.sessions()?.get(brandString<SessionId>(sessionId))?.header.origin === 'subagent'
    if (child) reject('subagent routing guard is unavailable. Start a new child or disable subagent routing rules.')
    return undefined
  }
}

/**
 * Enforce local child policy at creation and recheck it against live permissions
 * before inference.
 *
 * @param ctx - a context carrying agents and sessions.
 * @param deps - current settings, catalog, preferences, tiers and snapshot storage.
 * @returns the adapter's child-route guard.
 */
export function registerSubagentRuntime(ctx: Context, deps: RuntimeDeps) {
  const active = new WeakMap<Agent, Snapshot>()
  const native = new AsyncLocalStorage<{ parent: string; explicit: boolean; effort?: string; groupRef?: string; tier?: string }>()
  // An omitted route may come from the user's DSH default, not an autonomous model selection.
  ctx.on('tools/execute', (exec, next) => {
    if (!deps.settings().enabled || !exec.agent || !isDelegationDefinition(exec.definition)) return next()
    // Native DSH schemas do not declare NearToken's routing fields, but tool
    // arguments reach this hook before dispatch. Read the same override names
    // as `neartoken_subagent` so a generic delegation can pick an allowed group,
    // service tier or effort without going through the NearToken wrapper.
    const args = exec.arguments as {
      model?: string; provider?: string; reasoning_effort?: string; group?: string; groupRef?: string; service_tier?: string
    } | undefined
    // Match DSH: optional route fields sent as empty strings are omitted.
    const hasText = (value: unknown): value is string => typeof value === 'string' && value !== ''
    const group = hasText(args?.group) ? args.group : hasText(args?.groupRef) ? args.groupRef : undefined
    return native.run({
      parent: exec.agent.id,
      explicit: hasText(args?.model) || hasText(args?.provider),
      effort: hasText(args?.reasoning_effort) ? args.reasoning_effort : undefined,
      groupRef: group,
      tier: hasText(args?.service_tier) ? args.service_tier : undefined,
    }, next)
  })

  async function snapshot(agent: Agent): Promise<Snapshot | undefined> {
    const live = active.get(agent)
    if (live) return live
    await deps.snapshots.ensureLoaded()
    const saved = restore(deps.snapshots.peek(agent.id))
    if (saved) active.set(agent, saved)
    return saved
  }

  async function inherited(parent: Agent, selection: ModelSelection, catalog: SubagentCatalog): Promise<ChildRoute> {
    const model = selection.model
    if (parent.session.header.origin === 'subagent') {
      const saved = await snapshot(parent)
      if (!saved || saved.route.model !== model) reject('No verified parent child route. Start a new child.')
      return checked(catalog, saved)
    }
    await Promise.all([deps.preferences.ensureLoaded(), deps.tiers.ensureLoaded()])
    const choice = deps.preferences.peekChoice(parent.id)
    const groupRef = await deps.resolveInheritedGroup(model, choice)
    if (!groupRef) reject(`Select a valid billing group for the parent model "${model}".`)
    const tier = deps.tiers.peek(parent.id)
    return { model, groupRef, tier: isGptModel(model) && isServiceTier(tier) ? tier : 'default', effort: selection.reasoningEffort ?? '' }
  }

  async function initialize(agent: Agent, selection: ModelSelection, startup: boolean): Promise<ChildRoute> {
    const { model, reasoningEffort } = selection
    if (model.includes('::')) reject('Legacy grouped model IDs are not supported for children.')
    const parentId = agent.session.header.parentSession
    if (!parentId) reject('Missing child parent identity.')
    const catalog = await deps.catalog()
    const previous = startup ? undefined : await snapshot(agent)
    if (!startup && !previous) reject('No saved child routing preferences. Start a new child with the current settings.')
    if (previous && previous.route.model !== model) {
      reject('Saved child routing preferences do not match the selected model. Start a new child.')
    }
    if (previous?.route.model === model) return checked(catalog, previous)
    const owner = ctx.agents.get(parentId)
    const source = owner?.model.current()
    const same = source?.provider === 'neartoken' && source.model === model
    const parent = owner && source && same && catalog.settings.models[model]?.sameModel !== 'defaults'
      ? await inherited(owner, source, catalog) : undefined
    const request = startup ? currentChildRequest(parentId, agent.id) : undefined
    const call = startup ? native.getStore() : undefined
    const direct = call?.parent === parentId ? call : undefined
    const queued = startup ? activation.getStore() : undefined
    const requested = queued?.parent === parentId ? queued : undefined
    // A native launch that omitted model/provider but resolved to another model is
    // a DSH default route, never an implicit same-model inheritance.
    // Other launch paths must identify their request as implicit; an unknown
    // startup route is treated as explicit selection rather than inheriting.
    const explicitModel = request?.explicitModel
      ?? (direct ? direct.explicit || !same : requested ? requested.explicitModel || !same : true)
    const overrides = { ...request?.overrides }
    // Only an explicitly supplied native argument is an override. DSH copies
    // the parent's effort into same-model children on its own; that inherited
    // value is never authorization to pick an effort. Group and service tier
    // overrides go through the same permission check as the wrapper's.
    if (direct?.groupRef !== undefined && overrides.groupRef === undefined) overrides.groupRef = direct.groupRef
    if (direct?.tier !== undefined && overrides.tier === undefined) {
      if (!isServiceTier(direct.tier)) reject(`Invalid service tier "${direct.tier}".`)
      overrides.tier = direct.tier
    }
    if (direct?.effort !== undefined && overrides.effort === undefined) overrides.effort = direct.effort
    const route = resolveChildRoute(catalog, model, parent, overrides, explicitModel)
    if (route.effort !== (reasoningEffort ?? '')) {
      if (!startup) reject('Select the configured child reasoning effort before continuing.')
      agent.model.select({ provider: 'neartoken', model,
        ...route.effort ? { reasoningEffort: brandString<NonNullable<ModelSelection['reasoningEffort']>>(route.effort) } : {} })
    }
    const saved = { route, parent, overrides, explicitModel }
    await deps.snapshots.set(agent.id, JSON.stringify(saved))
    active.set(agent, saved)
    return route
  }

  ctx.on('agent/created', async ({ agent, source }) => {
    const { origin, parentSession } = agent.session.header
    if (origin !== 'subagent') return
    if (!deps.settings().enabled) return
    const selection = agent.model.current()
    const request = parentSession && source === 'startup' ? currentChildRequest(parentSession, agent.id) : undefined
    if (request && (selection?.provider !== 'neartoken' || selection.model !== request.targetModel)) {
      reject('Child model or settings changed during delegation. Retry with the current configuration.')
    }
    if (selection?.provider !== 'neartoken') return
    const route = await initialize(agent, selection, source === 'startup')
    if (source !== 'startup' && route.effort !== (selection.reasoningEffort ?? '')) reject('Restored child reasoning effort changed.')
  })

  ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
    if (deps.settings().enabled && agent.session.header.origin === 'subagent' && modelSelection.provider === 'neartoken') {
      const route = await initialize(agent, modelSelection, false)
      if ((modelSelection.reasoningEffort ?? '') !== route.effort) reject('Child reasoning effort differs from its approved route.')
    }
    return next()
  })

  return async (sessionId: string | undefined, model: string): Promise<ChildRoute | undefined> => {
    if (!sessionId || !deps.settings().enabled) return undefined
    const id = brandString<SessionId>(sessionId)
    const agent = ctx.agents.get(id)
    if (!agent) {
      if (ctx.sessions.get(id)?.header.origin === 'subagent') reject('Child has no active agent.')
      return undefined
    }
    if (agent.session.header.origin !== 'subagent') return undefined
    const saved = await snapshot(agent)
    if (!saved || saved.route.model !== model || model.includes('::')) reject('No approved child route for this model.')
    return checked(await deps.catalog(), saved)
  }
}
