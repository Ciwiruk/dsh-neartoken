/**
 * The AsyncLocalStorage handoff between the wrapper tool and the native child
 * lifecycle: concurrent launches keep their own request, and no async context
 * outlives its launch.
 */
import { describe, expect, it } from 'vitest'
import { currentChildRequest, withChildRequest } from './subagent-handoff.ts'

type Request = Parameters<typeof withChildRequest>[1]

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('subagent handoff', () => {
  it('keeps concurrent launches independent across awaits', async () => {
    const releaseA = deferred()
    const seenA: Request[] = []
    const seenB: Request[] = []
    const requestA: Request = { targetModel: 'gpt-a', overrides: { tier: 'fast' }, explicitModel: true }
    const requestB: Request = { targetModel: 'gpt-b', overrides: { groupRef: '#5' }, explicitModel: false }
    const first = withChildRequest('parent', requestA, async () => {
      await releaseA.promise
      seenA.push(currentChildRequest('parent', 'child-a')!)
      return 'A'
    })
    const second = withChildRequest('parent', requestB, async () => {
      seenB.push(currentChildRequest('parent', 'child-b')!)
      releaseA.resolve()
      return 'B'
    })
    await expect(Promise.all([first, second])).resolves.toEqual(['A', 'B'])
    expect(seenA).toEqual([requestA])
    expect(seenB).toEqual([requestB])
    expect(seenA[0]).not.toBe(seenB[0])
  })

  it('returns undefined outside a launch and for another parent, and allows only one child per launch', async () => {
    expect(currentChildRequest('parent', 'child')).toBeUndefined()
    const request: Request = { targetModel: 'gpt-a', overrides: {}, explicitModel: false }
    let wrongParent: unknown = 'unset'
    await withChildRequest('parent', request, async () => {
      wrongParent = currentChildRequest('other', 'child-x')
      expect(currentChildRequest('parent', 'child-a')).toBe(request)
      // Asking again for the same child is idempotent.
      expect(currentChildRequest('parent', 'child-a')).toBe(request)
      return undefined
    })
    expect(wrongParent).toBeUndefined()
    await expect(withChildRequest('parent', request, async () => {
      currentChildRequest('parent', 'child-a')
      currentChildRequest('parent', 'child-b')
      return undefined
    })).rejects.toThrow(/additional child/)
  })

  it('removes the entry after success, so a retained async context cannot claim a later child', async () => {
    const request: Request = { targetModel: 'gpt-a', overrides: { effort: 'low' }, explicitModel: false }
    let late: (() => unknown) | undefined
    await withChildRequest('parent', request, async () => {
      expect(currentChildRequest('parent', 'child-a')).toBe(request)
      late = () => currentChildRequest('parent', 'child-a')
      return 'done'
    })
    expect(late?.()).toBeUndefined()
  })

  it('cleans up after a dispatch failure and after a launch that confirms no child', async () => {
    const request: Request = { targetModel: 'gpt-a', overrides: {}, explicitModel: true }
    let lateThrow: (() => unknown) | undefined
    await expect(withChildRequest('parent', request, async () => {
      expect(currentChildRequest('parent', 'child-fail')).toBe(request)
      lateThrow = () => currentChildRequest('parent', 'child-fail')
      throw new Error('native tool failed')
    })).rejects.toThrow('native tool failed')
    expect(lateThrow?.()).toBeUndefined()

    let lateUnconfirmed: (() => unknown) | undefined
    await expect(withChildRequest('parent', request, async () => {
      lateUnconfirmed = () => currentChildRequest('parent', 'child-late')
      return 'returned without a child'
    })).rejects.toThrow(/no local child confirmed/)
    expect(lateUnconfirmed?.()).toBeUndefined()

    // A fresh launch after both failures still works.
    await expect(withChildRequest('parent', request, async () => {
      expect(currentChildRequest('parent', 'child-ok')).toBe(request)
      return 'ok'
    })).resolves.toBe('ok')
  })
})
