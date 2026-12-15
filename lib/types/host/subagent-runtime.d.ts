import { type Context } from '@deepseek-ai/cordis';
import { type ChildRoute, type SubagentCatalog, type SubagentSettings } from '../protocol.ts';
import type { NearTokenSessionPreferences } from './session-preference.ts';
interface RuntimeDeps {
    settings: () => SubagentSettings;
    catalog: () => Promise<SubagentCatalog>;
    preferences: NearTokenSessionPreferences;
    tiers: NearTokenSessionPreferences;
    snapshots: NearTokenSessionPreferences;
}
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
 * Enforce local child policy at creation and recheck it against live permissions
 * before inference.
 *
 * @param ctx - a context carrying agents and sessions.
 * @param deps - current settings, catalog, preferences, tiers and snapshot storage.
 * @returns the adapter's child-route guard.
 */
export declare function registerSubagentRuntime(ctx: Context, deps: RuntimeDeps): (sessionId: string | undefined, model: string) => Promise<ChildRoute | undefined>;
export {};
