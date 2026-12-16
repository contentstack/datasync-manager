/**
 * Reproduction tests for findings M1, M5, M6, M7, M8, M12, M19 (api.ts).
 * They use only a stubbed https.request and jest fake timers, so they run
 * against the old and the new api.ts alike. No socket, no port.
 */
import { init, get } from '../src/api'
import { config as internalConfig } from '../src/config'
import { cloneDeep } from 'lodash'
import { setLogger } from '../src/util/logger'
import { stubHttps, flush } from './dummy/audit-api-stub'

const baseConfig = () => cloneDeep({
  ...internalConfig.contentstack,
  apiKey: 'API_KEY',
  deliveryToken: 'TOKEN',
  host: 'api.example.test',
  protocol: 'https:',
  port: 443,
  verbs: { get: 'GET' },
})

// run a get() with fake timers, advancing time until it settles
const settle = async (p: Promise<any>, stepMs = 60 * 1000, maxSteps = 200) => {
  let out: any
  let done = false
  p.then((v) => { out = { ok: v }; done = true }, (e) => { out = { err: e }; done = true })
  for (let i = 0; i < maxSteps && !done; i++) {
    await flush()
    await advance(stepMs)
  }
  await flush()
  if (!done) {
    throw new Error('did not settle')
  }

  return out
}

const advance = (ms: number) => (jest as any).advanceTimersByTimeAsync(ms)
const ok = JSON.stringify({ items: [] })

beforeAll(() => setLogger())
beforeEach(() => {
  (jest as any).useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
  init(baseConfig())
})
afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe('M1 retry must not double the query string', () => {
  test('second attempt path equals first attempt path', async () => {
    const { calls } = stubHttps([{ status: 503, body: 'x' }, { status: 200, body: ok }])
    const r = await settle(get({ path: '/v3/stacks/sync', qs: { a: 1, pagination_token: 'X' } }))
    expect(r.ok).toEqual({ items: [] })
    expect(calls.length).toBe(2)
    expect(calls[0].options.path).toBe('/v3/stacks/sync?a=1&pagination_token=X')
    expect(calls[1].options.path).toBe(calls[0].options.path)
  })
})

describe('M8 bad bodies', () => {
  test('non JSON 200 body rejects, does not throw outside the promise', async () => {
    stubHttps([{ status: 200, body: '<html>edge error</html>' }])
    const r = await settle(get({ path: '/v3/stacks/sync' }))
    expect(r.err).toBeInstanceOf(Error)
  })
  test('3xx is not a success', async () => {
    stubHttps([{ status: 302, body: '<html></html>', headers: { location: 'https://elsewhere.test/' } }])
    const r = await settle(get({ path: '/v3/stacks/sync' }))
    expect(r.err).toBeInstanceOf(Error)
  })
})

describe('M5 retry budget', () => {
  test('5xx keeps retrying for much longer than 5 seconds', async () => {
    const steps: any[] = []
    for (let i = 0; i < 12; i++) { steps.push({ status: 503, body: 'x' }) }
    steps.push({ status: 200, body: ok })
    const { calls } = stubHttps(steps)
    const r = await settle(get({ path: '/v3/stacks/sync', qs: { a: 1 } }))
    expect(r.ok).toEqual({ items: [] })
    expect(calls.length).toBe(13)
  })
})

describe('M6 rate limit', () => {
  test('429 does not end on the attempt count, only on the time budget', async () => {
    const c = baseConfig()
    c.MAX_RETRY_LIMIT = 3
    init(c)
    const { calls } = stubHttps([{ status: 429, body: '{}' }])
    const r = await settle(get({ path: '/v3/stacks/sync' }))
    expect(r.err).toBeInstanceOf(Error)
    expect(r.err.reason).toBe('budget')
    expect(calls.length).toBeGreaterThan(3)
  })
  test('Retry-After seconds is honoured', async () => {
    const { calls } = stubHttps([{ status: 429, body: '{}', headers: { 'retry-after': '20' } }, { status: 200, body: ok }])
    const p = get({ path: '/v3/stacks/sync' })
    await flush()
    await advance(10000)
    expect(calls.length).toBe(1)
    await advance(11000)
    await flush()
    expect(calls.length).toBe(2)
    await expect(p).resolves.toEqual({ items: [] })
  })
})

describe('M7 timeout', () => {
  test('a timeout settles once, is retried, and leaves no second request behind', async () => {
    const { calls } = stubHttps([{ hang: true }, { status: 200, body: ok }])
    const p = get({ path: '/v3/stacks/sync' })
    await flush()
    calls[0].req.timeoutCb()
    const r = await settle(p)
    expect(r.ok).toEqual({ items: [] })
    expect(calls.length).toBe(2)
  })
})

describe('M12 typed errors', () => {
  test('422 rejects with status and error code, not a raw string', async () => {
    stubHttps([{ status: 422, body: JSON.stringify({ error_code: 999, error_message: 'bad', errors: {} }) }])
    const r = await settle(get({ path: '/v3/stacks/sync' }))
    expect(typeof r.err).not.toBe('string')
    expect(r.err.status).toBe(422)
    expect(r.err.errorCode).toBe(999)
  })
})

describe('M19 compression', () => {
  test('sends Accept-Encoding and decodes gzip', async () => {
    const zlib = require('zlib')
    const { calls } = stubHttps([{ status: 200, body: zlib.gzipSync(Buffer.from(ok)), headers: { 'content-encoding': 'gzip' } }])
    const r = await settle(get({ path: '/v3/stacks/sync' }))
    expect(calls[0].options.headers['Accept-Encoding']).toMatch(/gzip/)
    expect(r.ok).toEqual({ items: [] })
  })
})
