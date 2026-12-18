/**
 * Pure authorization rules shared by settings validation, child startup and
 * request validation. Fail-closed: an absent or unknown value never grants a
 * model, billing group, service tier or reasoning effort.
 *
 * @module
 */
import {
  isGptModel, isServiceTier, type ChildOverrides, type ChildRoute, type SubagentCatalog, type SubagentRule, type SubagentSettings,
} from '../protocol.ts'

type Offering = SubagentCatalog['models'][number]

function reject(reason: string): never {
  throw new Error(`NearToken: ${reason}`)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function offeringFor(catalog: SubagentCatalog, model: string): Offering {
  const offering = catalog.models.find(entry => entry.model === model)
  if (!offering || !model || model.includes('::') || Object.hasOwn(Object.prototype, model) || model === 'prototype') {
    reject(`Unknown subagent model "${model}".`)
  }
  return offering
}

function sameRule(rule: unknown, stored: SubagentRule): boolean {
  if (!record(rule)) return false
  const fields = ['selectable', 'sameModel', 'groupRef', 'tier', 'effort', 'groups', 'tiers', 'efforts']
  if (Object.keys(rule).some(key => !fields.includes(key))) return false
  const sameList = (value: unknown, expected: readonly string[]) =>
    Array.isArray(value) && value.length === expected.length && value.every((item, index) => item === expected[index])
  return rule.selectable === stored.selectable && rule.sameModel === stored.sameModel
    && rule.groupRef === stored.groupRef && rule.tier === stored.tier && rule.effort === stored.effort
    && sameList(rule.groups, stored.groups) && sameList(rule.tiers, stored.tiers)
    && sameList(rule.efforts, stored.efforts)
}

/** Never resolve an absent ref by display name, similar badge or catalog position. */
function checkGroup(entry: Offering, ref: string): void {
  if (typeof ref !== 'string' || !/^#[0-9]+$/.test(ref) || !entry.groups.some(group => group.ref === ref)) {
    reject(`Group "${ref}" is unavailable for "${entry.model}". Update NearToken subagent settings.`)
  }
}

function checkTier(entry: Offering, tier: string): void {
  if (!isServiceTier(tier) || (tier !== 'default' && !isGptModel(entry.model))) {
    reject(`Invalid service tier "${tier}" for "${entry.model}".`)
  }
}

function checkEffort(entry: Offering, effort: string): void {
  if (typeof effort !== 'string' || !entry.efforts.includes(effort)) {
    reject(`Invalid reasoning effort "${effort}" for "${entry.model}".`)
  }
}

/**
 * Validate an untrusted settings POST, independently of DSH's current
 * selection permission so restricted models remain editable. A rule for a
 * model outside the current catalog is accepted only when it exactly matches
 * its stored value, so unavailable or retired rules do not block unrelated
 * edits while new or altered rules still require a current offering.
 *
 * @param catalog - the current models and their valid groups and efforts.
 * @param settings - the untrusted `subagents` value to validate.
 * @returns nothing; throws a `NearToken:` error when the value is invalid.
 */
export function validateSettings(catalog: SubagentCatalog, settings: unknown): asserts settings is SubagentSettings {
  if (!record(settings) || typeof settings.enabled !== 'boolean'
    || !record(settings.models) || Object.keys(settings).some(key => !['enabled', 'models'].includes(key))) {
    reject('Invalid subagent settings.')
  }
  for (const [model, rule] of Object.entries(settings.models)) {
    const entry = catalog.models.find(candidate => candidate.model === model)
    if (!entry) {
      if (!Object.hasOwn(catalog.settings.models, model) || !sameRule(rule, catalog.settings.models[model]!)) {
        offeringFor(catalog, model)
      }
      continue
    }
    offeringFor(catalog, model)
    const fields = ['selectable', 'sameModel', 'groupRef', 'tier', 'effort', 'groups', 'tiers', 'efforts']
    if (!record(rule) || typeof rule.selectable !== 'boolean' || (rule.sameModel !== 'inherit' && rule.sameModel !== 'defaults')
      || typeof rule.groupRef !== 'string' || typeof rule.tier !== 'string' || typeof rule.effort !== 'string'
      || Object.keys(rule).some(key => !fields.includes(key))) {
      reject(`Invalid subagent rule for "${model}".`)
    }
    if (rule.groupRef !== '') checkGroup(entry, rule.groupRef)
    checkTier(entry, rule.tier)
    if (rule.effort !== '') checkEffort(entry, rule.effort)
    if (!permissionList(rule.groups) || !permissionList(rule.tiers) || !permissionList(rule.efforts)) {
      reject(`Invalid subagent permissions for "${model}".`)
    }
    for (const ref of rule.groups) checkGroup(entry, ref)
    if (!isGptModel(model) && rule.tiers.length) reject(`Service tier selection requires a GPT model, not "${model}".`)
    for (const tier of rule.tiers) checkTier(entry, tier)
    for (const effort of rule.efforts) checkEffort(entry, effort)
  }
}

function permissionList(list: unknown): list is string[] {
  return Array.isArray(list) && list.every(value => typeof value === 'string') && new Set(list).size === list.length
}

/**
 * Resolve one local NearToken child route. The caller bypasses this policy when
 * the feature is disabled.
 * Explicit model selection and individual setting overrides are independent permissions.
 * Only overrides the agent actually supplied belong here, never DSH's inherited values.
 *
 * @param catalog - current subagent rules and model choices.
 * @param model - bare model ID selected for the child.
 * @param parent - verified parent route when the child inherits its model, if any.
 * @param overrides - overrides explicitly requested by the agent.
 * @param explicitModel - whether the agent explicitly requested this model.
 * @returns the concrete route approved for every child request.
 */
export function resolveChildRoute(
  catalog: SubagentCatalog, model: string, parent: ChildRoute | undefined, overrides: ChildOverrides, explicitModel: boolean,
): ChildRoute {
  const { settings } = catalog
  if (!settings.enabled) reject('NearToken subagent controls are disabled.')
  const entry = offeringFor(catalog, model)
  const rule = Object.hasOwn(settings.models, model) ? settings.models[model] : undefined
  if (explicitModel && (!entry.dshAllowed || !rule?.selectable)) {
    reject(`Explicit selection of "${model}" is not allowed by DSH or NearToken subagent settings.`)
  }
  const base = parent?.model === model && rule?.sameModel !== 'defaults' ? parent : rule
  if (!base?.groupRef) reject(`No billing group configured for "${model}". Configure NearToken subagent defaults.`)
  const { groupRef = base.groupRef, tier = base.tier, effort = base.effort } = overrides
  if (overrides.groupRef !== undefined && !rule?.groups.includes(groupRef)) {
    reject(`Group "${groupRef}" is not allowed for "${model}".`)
  }
  if (overrides.tier !== undefined && (!isGptModel(model) || !rule?.tiers.includes(tier))) {
    reject(`Service tier "${tier}" is not allowed for "${model}".`)
  }
  if (overrides.effort !== undefined && !rule?.efforts.includes(effort)) {
    reject(`Reasoning effort "${effort}" is not allowed for "${model}".`)
  }
  checkGroup(entry, groupRef)
  checkTier(entry, tier)
  if (effort !== '') checkEffort(entry, effort)
  return { model, groupRef, tier, effort }
}
