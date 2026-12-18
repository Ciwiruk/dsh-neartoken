/**
 * Pure authorization rules shared by settings validation, child startup and
 * request validation. Fail-closed: an absent or unknown value never grants a
 * model, billing group, service tier or reasoning effort.
 *
 * @module
 */
import { type ChildOverrides, type ChildRoute, type SubagentCatalog, type SubagentSettings } from '../protocol.ts';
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
export declare function validateSettings(catalog: SubagentCatalog, settings: unknown): asserts settings is SubagentSettings;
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
export declare function resolveChildRoute(catalog: SubagentCatalog, model: string, parent: ChildRoute | undefined, overrides: ChildOverrides, explicitModel: boolean): ChildRoute;
