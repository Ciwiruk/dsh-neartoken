import type { Context } from '@deepseek-ai/cordis';
import { type SubagentCatalog } from '../protocol.ts';
interface ToolDeps {
    catalog(): Promise<SubagentCatalog>;
}
/**
 * Register `neartoken_subagent_options` and `neartoken_subagent`.
 *
 * @param ctx - a context carrying `tools`.
 * @param deps - catalog provider.
 * @returns the disposer that unmounts both tools.
 */
export declare function registerSubagentTools(ctx: Context, deps: ToolDeps): () => void;
export {};
