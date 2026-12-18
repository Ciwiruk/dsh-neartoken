import { type Context } from '@deepseek-ai/cordis';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { type ChildRoute, type SubagentCatalog, type SubagentSettings } from '../protocol.ts';
import type { GroupChoice } from './chat-select.ts';
import type { NearTokenSessionPreferences } from './session-preference.ts';
interface RuntimeDeps {
    settings: () => SubagentSettings;
    catalog: () => Promise<SubagentCatalog>;
    preferences: NearTokenSessionPreferences;
    tiers: NearTokenSessionPreferences;
    snapshots: NearTokenSessionPreferences;
    /** Resolve over the full parent catalog, including legacy offerings without a stable ref. */
    resolveInheritedGroup: (model: string, choice: GroupChoice | undefined) => string | undefined | Promise<string | undefined>;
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
export declare function recordedChildRoute(raw: string | undefined): ChildRoute | undefined;
/**
 * Observe explicit model requests made through the optional `subagents`
 * service. Only this observation depends on that service: lifecycle guards and
 * the adapter guard stay registered while agents and sessions are available, so
 * unloading or reloading subagent support never fails open a live child.
 *
 * @param ctx - a context carrying the optional `subagents` service.
 */
export declare function observeSubagentActivations(ctx: Context): void;
/**
 * The adapter's child guard while the agents and sessions registries are
 * absent. Ordinary conversations route as before; a session known to be a
 * NearToken child, by its saved snapshot or its session header, is refused
 * rather than billed on a route nothing can check.
 *
 * @param deps - current settings, snapshot storage and the optional sessions registry.
 * @returns the adapter's child-route guard.
 */
export declare function unavailableChildGuard(deps: {
    settings: () => SubagentSettings;
    snapshots: NearTokenSessionPreferences;
    sessions: () => {
        get(id: SessionId): {
            header: {
                origin?: string;
            };
        } | undefined;
    } | undefined;
}): (sessionId: string | undefined, _model: string) => Promise<ChildRoute | undefined>;
/**
 * Enforce local child policy at creation and recheck it against live permissions
 * before inference.
 *
 * @param ctx - a context carrying agents and sessions.
 * @param deps - current settings, catalog, preferences, tiers and snapshot storage.
 * @returns the adapter's child-route guard.
 */
export declare function registerSubagentRuntime(ctx: Context, deps: RuntimeDeps): (sessionId: string | undefined, model: string) => Promise<ChildRoute | undefined>;
export {};
