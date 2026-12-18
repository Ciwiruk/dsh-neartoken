/**
 * Profile-backed delegation policy and the choices available in its editor.
 * Reads are side-effect free; writes go through the plugin's settings service.
 *
 * @module
 */
import type { SubagentCatalog, SubagentSettings } from '../protocol.ts';
import { type GroupChoice } from './chat-select.ts';
import type { NearTokenRoute } from './pricing.ts';
import { type WhitelistSettings } from './whitelist.ts';
/** Optional Host service; missing or disabled never grants explicit model selection. */
export interface ModelSelectionPolicy {
    allowedRoutes(): readonly {
        provider: string;
        model: string;
    }[] | undefined;
}
/**
 * Build the editor and policy catalog. Keep inherited models editable even when
 * DSH does not authorize explicit selection; an unreadable policy authorizes no
 * explicit model.
 *
 * @param settings - the stored subagent rules.
 * @param chatRoutes - the full NearToken chat catalog.
 * @param enabled - the model whitelist; empty enables every model.
 * @param overrides - per-model reasoning overrides used to compute valid efforts.
 * @param selection - optional DSH selection policy.
 * @returns the catalog consumed by the editor, tools and runtime guards.
 */
export declare function buildChildCatalog(settings: SubagentSettings, chatRoutes: readonly NearTokenRoute[], enabled: readonly string[], overrides: Readonly<Record<string, {
    readonly reasoning?: readonly string[];
}>>, selection: ModelSelectionPolicy | undefined): SubagentCatalog;
/**
 * Resolve the parent's billing group over its full chat catalog before handing
 * a group reference to a same-model child. The editor catalog omits legacy
 * groups without a stable reference, so resolving against it could silently
 * bill another group. When ordinary parent routing selects such a group, the
 * child cannot persist an equivalent route and must not start.
 *
 * @param chatRoutes - the full chat catalog in provider order.
 * @param enabled - the model whitelist; empty enables every model.
 * @param model - the parent's selected model.
 * @param choice - the parent conversation's stored group choice, if any.
 * @returns the selected offering's stable reference, or undefined when it has none.
 */
export declare function resolveInheritedGroupRef(chatRoutes: readonly NearTokenRoute[], enabled: readonly string[], model: string, choice: GroupChoice | undefined): string | undefined;
/**
 * Validate and persist subagent rules. Validation errors are client errors;
 * persistence failures reach the normal Host error path.
 *
 * @param catalog - the current models and valid choices.
 * @param settings - the untrusted POST body.
 * @param service - the transaction settings service, when available.
 * @param entryId - the plugin's entry in the profile patch.
 * @returns a refusal message for an invalid body, or undefined after a save.
 */
export declare function saveChildSettings(catalog: SubagentCatalog, settings: unknown, service: WhitelistSettings | undefined, entryId: string): Promise<{
    message: string;
} | undefined>;
