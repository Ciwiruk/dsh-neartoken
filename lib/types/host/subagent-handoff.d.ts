import type { ChildOverrides } from '../protocol.ts';
interface ChildRequest {
    readonly targetModel: string;
    readonly overrides: ChildOverrides;
    readonly explicitModel: boolean;
}
/**
 * Claim the pending launch for the local child being created. A creation
 * listener calls this before DSH accepts the child's first message.
 *
 * @param parentId - session ID of the delegating parent.
 * @param childId - session ID of the child being announced.
 * @returns the pending request, or undefined for unrelated children.
 */
export declare function currentChildRequest(parentId: string, childId: string): ChildRequest | undefined;
/**
 * Run one native delegation with its NearToken request in async context and
 * require that a local child confirmed it before returning.
 *
 * @param parentId - session ID of the delegating parent.
 * @param request - the target model, overrides and explicit-selection flag.
 * @param dispatch - the native tool execution to run.
 * @returns the native tool's result.
 */
export declare function withChildRequest<T>(parentId: string, request: ChildRequest, dispatch: () => Promise<T>): Promise<T>;
export {};
