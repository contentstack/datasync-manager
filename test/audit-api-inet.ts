/**
 * inet.ts: poke() after a reconnect must not leave an unhandled rejection, and
 * netConnectivityIssues must accept any value. dns-socket and the engine are faked.
 */
const mockPoke = jest.fn()
const mockQuery = jest.fn()
jest.mock('../src/index', () => ({
  getConfig: () => ({ syncManager: { inet: {
    dns: '127.0.0.1', host: 'example.test', port: 53, retries: 1, retryIncrement: 10,
    retryTimeout: 10, timeout: 10, type: 'A',
  } } }),
}))
jest.mock('../src/core/index', () => ({ poke: (...args) => mockPoke(...args) }))
jest.mock('dns-socket', () => () => ({
  destroy: (cb) => cb(),
  query: (...args) => mockQuery(...args),
}))

import { setLogger } from '../src/util/logger'
import { init, netConnectivityIssues } from '../src/core/inet'

beforeAll(() => setLogger())

describe('poke after reconnect', () => {
  test('a rejected poke is caught and does not become an unhandled rejection', async () => {
    const unhandled: any[] = []
    const onUnhandled = (reason) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    ;(jest as any).useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
    try {
      mockPoke.mockImplementation(() => Promise.reject(new Error('resume failed')))
      // 1: offline, 2: back online
      mockQuery.mockImplementationOnce((_q, _p, _d, cb) => cb(new Error('offline')))
      mockQuery.mockImplementationOnce((_q, _p, _d, cb) => cb(null))
      init()
      jest.advanceTimersByTime(10) // first check, fails, schedules the next
      jest.advanceTimersByTime(1000) // second check, succeeds, calls poke
      await new Promise((resolve) => setImmediate(resolve))
      await new Promise((resolve) => setImmediate(resolve))
      expect(mockPoke).toHaveBeenCalledTimes(1)
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
      ;(jest as any).clearAllTimers()
      jest.useRealTimers()
    }
  })
})

describe('netConnectivityIssues takes any value', () => {
  test.each([undefined, null, 0, 1, '', 'ECONNRESET', true, {}, [], () => 1, { message: 5 }, { message: {} }, { code: 5 }])(
    'does not throw for %p and says false', (value) => {
      expect(() => netConnectivityIssues(value)).not.toThrow()
      expect(netConnectivityIssues(value)).toBe(false)
    })
  test('true for the network codes and for socket hang up', () => {
    for (const code of ['ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'EHOSTUNREACH']) {
      expect(netConnectivityIssues({ code })).toBe(true)
    }
    expect(netConnectivityIssues(new Error('socket hang up'))).toBe(true)
  })
  test('looks into lastError, also a circular one', () => {
    expect(netConnectivityIssues({ lastError: { code: 'ECONNRESET' } })).toBe(true)
    expect(netConnectivityIssues({ lastError: { status: 503 } })).toBe(false)
    const a: any = {}
    a.lastError = { lastError: a }
    expect(netConnectivityIssues(a)).toBe(false)
  })
})
