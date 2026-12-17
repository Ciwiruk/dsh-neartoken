/**
 * Profile-backed delegation policy and the choices available in its editor.
 * Reads are side-effect free; writes go through the plugin's settings service.
 *
 * @module
 */
import type { SubagentCatalog, SubagentSettings } from '../protocol.ts';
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
