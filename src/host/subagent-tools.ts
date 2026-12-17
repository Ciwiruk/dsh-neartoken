/**
 * NearToken routing tools augment the caller's native delegation tool, never
 * replace it. The native tool still owns approvals, restrictions and execution.
 *
 * @module
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  isGptModel, isServiceTier, SERVICE_TIERS, type ChildOverrides, type SubagentCatalog,
} from '../protocol.ts'
import { findDelegationDefinition } from './delegation-definition.ts'
import { withChildRequest } from './subagent-handoff.ts'

interface ToolDeps {
  catalog(): Promise<SubagentCatalog>
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function optionsFor(catalog: SubagentCatalog, parentModel: string | undefined, canSelect: boolean) {
  const { settings, models } = catalog
  if (!settings.enabled) throw new Error('NearToken: subagent routing is disabled.')
  return models.flatMap(({ model, groups, efforts, dshAllowed }) => {
    const rule = Object.hasOwn(settings.models, model) ? settings.models[model] : undefined
    const isParent = model === parentModel
    const inherited = isParent && rule?.sameModel !== 'defaults'
    if (!rule) {
      // An unconfigured parent may still inherit its own verified route; nothing else is authorized.
      return inherited ? [{
        model, selectable: false, dshAllowed, parent: true, defaults: 'inherit' as const,
        groups: [], service_tiers: [], reasoning_efforts: [],
      }] : []
    }
    const selectable = canSelect && dshAllowed && rule.selectable
    if (!selectable && !isParent) return []
    if (!inherited && (!groups.some(group => group.ref === rule.groupRef)
      || (rule.effort && !efforts.includes(rule.effort)) || !isServiceTier(rule.tier)
      || (!isGptModel(model) && rule.tier !== 'default'))) return []
    return [{
      model, selectable, dshAllowed, parent: isParent,
      defaults: inherited ? 'inherit' as const : { group: rule.groupRef, service_tier: rule.tier, reasoning_effort: rule.effort },
      groups: groups.filter(group => rule.groups.includes(group.ref)),
      service_tiers: isGptModel(model) ? SERVICE_TIERS.filter(value => rule.tiers.includes(value)) : [],
      reasoning_efforts: canSelect ? efforts.filter(value => rule.efforts.includes(value)) : [],
    }]
  })
}

function codeList(values: readonly string[]): string {
  return values.length === 0 ? 'none' : values.map(value => `\`${value}\``).join(', ')
}

/**
 * Render the live NearToken delegation guide placed in the system prompt.
 *
 * The guide deliberately travels in the prompt rather than only in the two
 * routing tools: profiles may filter inherited tools, but the native
 * `subagent` tool stays visible and accepts NearToken's additional routing
 * fields. Listing the permitted groups with their price ratios here lets an
 * agent turn a request such as "0.5 pricing" into the exact group ref without
 * inspecting source files or calling the public pricing endpoint.
 *
 * @param catalog - the live policy and choices built from the pricing catalog.
 * @returns markdown guidance, or an empty string while routing is disabled.
 */
export function renderSubagentGuidance(catalog: SubagentCatalog): string {
  if (!catalog.settings.enabled) return ''
  const routes = optionsFor(catalog, undefined, true).filter(option => option.selectable)
  const lines = [
    '# NearToken subagent routing',
    '',
    'Call the native `subagent` tool with `provider: "neartoken"` and one of the models below. Inside a PTC `run_code` program this is `await tools.subagent({...})`. NearToken also accepts `group` (a billing-group ref such as `"#38"`) and `service_tier` as additional routing arguments even though the native schema does not declare them; `reasoning_effort` is the native field.',
    'When `neartoken_subagent` is available it accepts the same `model`, `group`, `service_tier`, and `reasoning_effort` values directly.',
    'A requested price or multiplier is not a group ref: match it to the group with that `ratio` below and pass that group’s `ref` as `group`. Omit optional fields to use the defaults. These live rules are sufficient; do not inspect plugin source, profile files, or a pricing API to construct the call.',
    '',
    'Call shape (use only the fields allowed for the chosen model, with values from its lists):',
    '```ts',
    'await tools.subagent({',
    '  description: "<short task label>",',
    '  prompt: "<complete task and context for the child>",',
    '  provider: "neartoken",',
    '  model: "<model id>",',
    '  group: "<allowed group ref>",',
    '  reasoning_effort: "<allowed reasoning effort>",',
    '})',
    '```',
    'A successful call returns `started subagent <name>`; the completion notice is delivered automatically.',
    '',
  ]
  if (routes.length === 0) {
    lines.push('No NearToken child route is currently authorized for explicit selection.')
    return lines.join('\n')
  }
  lines.push('Authorized NearToken child routes:')
  for (const route of routes) {
    if (typeof route.defaults === 'string') continue
    const effort = route.defaults.reasoning_effort === '' ? '(adapter default)' : JSON.stringify(route.defaults.reasoning_effort)
    lines.push(`- \`${route.model}\``)
    lines.push(`  - defaults: group ${JSON.stringify(route.defaults.group)}, service_tier ${JSON.stringify(route.defaults.service_tier)}, reasoning_effort ${effort}`)
    const overrides: string[] = []
    if (route.groups.length > 0) {
      overrides.push(`group ${route.groups.map(group => `\`${group.ref}\` (ratio ${group.ratio}, ${JSON.stringify(group.name)})`).join('; ')}`)
    }
    if (route.service_tiers.length > 0) overrides.push(`service_tier ${codeList(route.service_tiers)}`)
    if (route.reasoning_efforts.length > 0) overrides.push(`reasoning_effort ${codeList(route.reasoning_efforts)}`)
    lines.push(`  - allowed overrides: ${overrides.length === 0 ? 'none; use the defaults' : overrides.join('; ')}`)
  }
  return lines.join('\n')
}

/**
 * Check the same scoped delegation definition and step that DSH will dispatch.
 *
 * @param ctx - tool context used to read DSH's model-selection policy.
 * @param deps - catalog provider.
 * @param exec - current tool execution context.
 * @returns the caller, available options and native delegation target.
 */
async function choices(ctx: Context, deps: ToolDeps, exec: ToolRunContext) {
  const parent = exec.agent
  if (!parent) throw new Error('NearToken: delegation requires a calling agent.')
  const catalog = await deps.catalog()
  exec.signal.throwIfAborted()
  const native = findDelegationDefinition(exec.toolStep?.declarations ?? [])
  if (!native || !exec.toolStep?.declares(native)) throw new Error('NearToken: native delegation is unavailable in this step.')
  const parameters = native.parameters.properties
  const canSelect = typeof parameters === 'object' && parameters !== null && 'provider' in parameters && 'model' in parameters
  const route = parent.model.current()
  const parentModel = route?.provider === 'neartoken' ? route.model : undefined
  let defaultRoute: { provider: string; model: string } | undefined
  let dshSelectionDisabled = false
  if (canSelect) {
    try {
      const policy = ctx.get('subagentModelSelection') as {
        defaultRoute?(): { provider: string; model: string } | undefined
        allowedRoutes?(): readonly { provider: string; model: string }[] | undefined
      } | undefined
      defaultRoute = policy?.defaultRoute?.()
      // When DSH model selection is disabled, its native tool still lets an
      // explicit request name the parent route; an undefined allowlist is that
      // state, not an empty deny-list.
      dshSelectionDisabled = policy?.allowedRoutes?.() === undefined
    } catch {
      // An unreadable DSH policy cannot be relied on; the native tool reports its own error.
      defaultRoute = undefined
      dshSelectionDisabled = false
    }
  }
  return { parent, parentModel, canSelect, options: optionsFor(catalog, parentModel, canSelect), native, defaultRoute, dshSelectionDisabled }
}

/**
 * Register `neartoken_subagent_options` and `neartoken_subagent`.
 *
 * @param ctx - a context carrying `tools`.
 * @param deps - catalog provider.
 * @returns the disposer that unmounts both tools.
 */
export function registerSubagentTools(ctx: Context, deps: ToolDeps): () => void {
  const options = ctx.tools.register(defineTool({
    name: 'neartoken_subagent_options', host: 'independent',
    description: 'Inspect NearToken child routes before delegating. With no model: usable models. With model: its defaults and permitted overrides, including billing group refs with their price ratios. For a non-selectable parent omit model.',
    parameters: { model: { type: 'string', description: 'Exact model ID for details.' } },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { options } = await choices(ctx, deps, exec)
      const requestedModel = hasText(args.model) ? args.model : undefined
      const entry = options.find(item => item.model === requestedModel)
      if (requestedModel !== undefined && !entry) {
        throw new Error(`NearToken: model "${requestedModel}" unavailable for delegation. Call neartoken_subagent_options with no arguments to list usable models.`)
      }
      return JSON.stringify(entry ?? options.map(({ model, selectable, parent }) => ({ model, selectable, parent })))
    },
  }))
  const spawn = ctx.tools.register(defineTool({
    name: 'neartoken_subagent', host: 'independent',
    description: 'Delegate a self-contained task on a NearToken child route. Check neartoken_subagent_options first; pass only its allowed model, group ref, service_tier, and reasoning_effort values. A requested price ratio maps to the group with that ratio. Returns the started child name.',
    parameters: {
      description: { type: 'string', required: true, description: 'Short task label.' },
      prompt: { type: 'string', required: true, description: 'Complete task and context for the child.' },
      name: { type: 'string', description: 'Unique child name.' },
      model: { type: 'string', description: 'Selectable model ID from neartoken_subagent_options. Omit to use the parent route when inheritance is permitted.' },
      group: { type: 'string', description: 'Allowed billing-group ref from options, e.g. "#38" (not the group name or price ratio).' },
      service_tier: { type: 'string', enum: [...SERVICE_TIERS], description: 'Allowed GPT service tier from options.' },
      reasoning_effort: { type: 'string', description: 'Allowed reasoning effort from options.' },
    },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { parent, parentModel, canSelect, options, native, defaultRoute, dshSelectionDisabled } = await choices(ctx, deps, exec)
      const requestedModel = hasText(args.model) ? args.model : undefined
      const explicitModel = requestedModel !== undefined
      const entry = options.find(item => item.model === (requestedModel ?? parentModel))
      if (!entry || (explicitModel && !entry.selectable)) {
        const models = options.filter(item => item.selectable).map(item => item.model)
        const requested = requestedModel === undefined ? '(parent route)' : `"${requestedModel}"`
        throw new Error(`NearToken: model ${requested} unavailable for delegation. Authorized selectable models: ${models.length === 0 ? 'none' : models.join(', ')}. Call neartoken_subagent_options for defaults and allowed overrides.`)
      }
      const overrides: ChildOverrides = {}
      if (hasText(args.group)) {
        if (!entry.groups.some(group => group.ref === args.group)) {
          const allowed = entry.groups.length === 0
            ? 'none'
            : entry.groups.map(group => `${group.ref} (ratio ${group.ratio})`).join(', ')
          throw new Error(`NearToken: billing group not permitted for "${entry.model}": "${args.group}". Allowed group refs: ${allowed}. Omit group to use the default.`)
        }
        overrides.groupRef = args.group
      }
      if (hasText(args.service_tier)) {
        if (!isServiceTier(args.service_tier) || !entry.service_tiers.includes(args.service_tier)) {
          throw new Error(`NearToken: service tier not permitted for "${entry.model}": "${args.service_tier}". Allowed service tiers: ${entry.service_tiers.length === 0 ? 'none' : entry.service_tiers.join(', ')}.`)
        }
        overrides.tier = args.service_tier
      }
      if (hasText(args.reasoning_effort)) {
        if (!canSelect) {
          throw new Error('NearToken: this native delegation tool cannot apply a reasoning effort override without route fields. Omit reasoning_effort.')
        }
        if (!entry.reasoning_efforts.includes(args.reasoning_effort)) {
          throw new Error(`NearToken: reasoning effort not permitted for "${entry.model}": "${args.reasoning_effort}". Allowed reasoning efforts: ${entry.reasoning_efforts.length === 0 ? 'none' : entry.reasoning_efforts.join(', ')}.`)
        }
        overrides.effort = args.reasoning_effort
      }
      // Only the native tool knows its configured provider, preset and depth limits.
      // Execute via DSH's batch pipeline so approvals, restrictions and guards still run.
      return withChildRequest(parent.id, { overrides, explicitModel, targetModel: entry.model }, async () => {
        const routeFields: Record<string, unknown> = {}
        // DSH requires a route for an explicit model, an effort override, or an
        // implicit launch its own default would send to another model. For an
        // implicit NearToken launch, naming the parent's route keeps it implicit
        // (outer explicitModel remains false) and only bridges DSH's tool contract.
        const mismatchedDefault = defaultRoute !== undefined
          && (defaultRoute.provider !== 'neartoken' || defaultRoute.model !== entry.model)
          ? defaultRoute.model : undefined
        if (explicitModel || mismatchedDefault !== undefined || overrides.effort !== undefined) {
          if (!explicitModel) {
            // While DSH model selection is disabled, DSH still permits naming
            // the parent route; only non-parent targets need the allowlist.
            const dshAllowsParentRoute = entry.dshAllowed || (entry.model === parentModel && dshSelectionDisabled)
            if (!dshAllowsParentRoute) {
              throw new Error(mismatchedDefault !== undefined
                ? `NearToken: DSH routes implicit delegation to "${mismatchedDefault}" and does not allow selecting "${entry.model}". Update DSH subagent model settings.`
                : `NearToken: DSH does not allow selecting "${entry.model}" for an inherited reasoning effort override.`)
            }
          }
          routeFields.provider = 'neartoken'
          routeFields.model = entry.model
          if (overrides.effort !== undefined) routeFields.reasoning_effort = overrides.effort
        }
        const batch = await ctx.tools.execute({
          agent: parent, toolStep: exec.toolStep, signal: exec.signal,
          calls: [{
            type: 'tool-call', id: ToolCallId(randomUUID()), name: native.name,
            arguments: JSON.stringify({
              description: args.description, prompt: args.prompt, name: args.name,
              ...routeFields,
            }),
          }],
        })
        for (const context of batch.additionalContexts) exec.deferContext(context)
        if (batch.concluded) exec.concludeTurn()
        const result = batch.results[0]?.result
        if (!result) throw new Error('NearToken: missing delegation result.')
        if (result.isError) throw new Error(result.error.message)
        return result.content.map(block => block.type === 'text' ? block.text : '').join('\n')
      })
    },
  }))
  return () => {
    options()
    spawn()
  }
}
