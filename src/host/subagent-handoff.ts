/**
 * Pass pending delegation overrides only along the awaited native launch, never
 * through a global next-child slot. AsyncLocalStorage keeps concurrent launches
 * isolated and attributes the one local child created during that launch.
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ChildOverrides } from '../protocol.ts'

interface ChildRequest {
  readonly targetModel: string
  readonly overrides: ChildOverrides
  readonly explicitModel: boolean
}

interface Launch {
  parentId: string
  request?: ChildRequest
  childId?: string
}

const launches = new AsyncLocalStorage<Launch>()

/**
 * Claim the pending launch for the local child being created. A creation
 * listener calls this before DSH accepts the child's first message.
 *
 * @param parentId - session ID of the delegating parent.
 * @param childId - session ID of the child being announced.
 * @returns the pending request, or undefined for unrelated children.
 */
export function currentChildRequest(parentId: string, childId: string): ChildRequest | undefined {
  const launch = launches.getStore()
  if (!launch?.request || launch.parentId !== parentId) return undefined
  if (launch.childId !== undefined && launch.childId !== childId) {
    throw new Error('NearToken: unexpected additional child in a single delegation.')
  }
  launch.childId = childId
  return launch.request
}

/**
 * Run one native delegation with its NearToken request in async context and
 * require that a local child confirmed it before returning.
 *
 * @param parentId - session ID of the delegating parent.
 * @param request - the target model, overrides and explicit-selection flag.
 * @param dispatch - the native tool execution to run.
 * @returns the native tool's result.
 */
export async function withChildRequest<T>(
  parentId: string, request: ChildRequest, dispatch: () => Promise<T>,
): Promise<T> {
  const launch: Launch = { parentId, request }
  try {
    const result = await launches.run(launch, dispatch)
    if (!launch.childId) throw new Error('NearToken: no local child confirmed the requested routing. Check active agents before retrying.')
    return result
  } finally {
    // Child execution can outlive the native tool's promise and retain its async context.
    delete launch.request
  }
}
