import type { Context } from '@deepseek-ai/cordis';
import { type SubagentCatalog } from '../protocol.ts';
interface ToolDeps {
    catalog(): Promise<SubagentCatalog>;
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
export declare function renderSubagentGuidance(catalog: SubagentCatalog): string;
/**
 * Register `neartoken_subagent_options` and `neartoken_subagent`.
 *
 * @param ctx - a context carrying `tools`.
 * @param deps - catalog provider.
 * @returns the disposer that unmounts both tools.
 */
export declare function registerSubagentTools(ctx: Context, deps: ToolDeps): () => void;
export {};
