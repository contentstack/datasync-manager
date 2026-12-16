/**
 * Retry policy, typed errors and decoding for src/api.ts.
 * https.request is replaced by a fake and sleeping is replaced by a recorder.
 * No socket, no port, no real waiting.
 */
// inet.ts imports the engine; the engine is not under test here
jest.mock('../src/index', () => ({ getConfig: () => ({}) }))
jest.mock('../src/core/index', () => ({ poke: () => undefined }))

import { cloneDeep } from 'lodash'
import util from 'util'
import zlib from 'zlib'
import {
  ApiError, ApiRetryError, InvalidTokenParameterError, get, init, _resetApiHooks, _setApiHooks,
} from '../src/api'
import { config as internalConfig } from '../src/config'
import { netConnectivityIssues } from '../src/core/inet'
import { setLogger } from '../src/util/logger'
import { flush, stubHttps } from './dummy/audit-api-stub'

const baseConfig = (extra: any = {}) => ({
  ...cloneDeep(internalConfig.contentstack),
  apiKey: 'API_KEY',
  deliveryToken: 'TOKEN',
  host: 'api.example.test',
  port: 443,
  protocol: 'https:',
  verbs: { get: 'GET' },
  ...extra,
})

const ok = JSON.stringify({ items: [] })
let waits: number[]
let clock: number

beforeAll(() => setLogger())
beforeEach(() => {
  waits = []
  clock = 1000000
  _setApiHooks({
    now: () => clock,
    random: () => 1, // top of the jitter range, so values are exact
    sleep: (ms: number) => { waits.push(ms); clock += ms; return Promise.resolve() },
  })
  init(baseConfig())
})
afterEach(() => {
  _resetApiHooks()
  jest.restoreAllMocks()
})

describe('defaults', () => {
  test('policy defaults are in the internal config', () => {
    expect(internalConfig.contentstack.MAX_RETRY_LIMIT).toBe(40)
    expect((internalConfig.contentstack as any).RETRY_DELAY_MAX).toBe(30000)
    expect((internalConfig.contentstack as any).RETRY_BUDGET_MINUTES).toBe(30)
  })
  test('init without any retry keys still has a limit', async () => {
    init({ apiKey: 'k', deliveryToken: 't', host: 'h.test', port: 443, protocol: 'https:', verbs: { get: 'GET' }, apis: {} })
    const { calls } = stubHttps([{ status: 503, body: 'x' }])
    await expect(get({ path: '/a' })).rejects.toBeInstanceOf(ApiRetryError)
    expect(calls.length).toBe(40)
  })
})

describe('M5 backoff', () => {
  test('waits grow, are capped at 30 s, and stop at the attempt limit', async () => {
    const { calls } = stubHttps([{ status: 503, body: 'x' }])
    const err: any = await get({ path: '/v3/stacks/sync' }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiRetryError)
    expect(err.reason).toBe('attempts')
    expect(err.message).toBe('Max retry limit exceeded!')
    expect(err.status).toBe(503)
    expect(calls.length).toBe(40)
    expect(waits.length).toBe(39)
    expect(waits.slice(0, 4)).toEqual([200, 400, 800, 1600])
    expect(Math.max(...waits)).toBe(30000)
    expect(waits[waits.length - 1]).toBe(30000)
  })
  test('jitter keeps each wait between half and the full step', async () => {
    _setApiHooks({ random: () => 0 })
    stubHttps([{ status: 503, body: 'x' }, { status: 503, body: 'x' }, { status: 200, body: ok }])
    await get({ path: '/a' })
    expect(waits).toEqual([100, 200])
  })
  test('time spent inside attempts counts towards the budget', async () => {
    init(baseConfig({ RETRY_BUDGET_MINUTES: 30, RETRY_DELAY_BASE: 1 }))
    const { calls } = stubHttps([{ status: 503, body: 'x', onCall: () => { clock += 5 * 60 * 1000 } }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.reason).toBe('budget')
    expect(calls.length).toBeLessThan(10)
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThan(1000)
  })
  test('the total budget stops the retries before the attempt limit', async () => {
    init(baseConfig({ RETRY_BUDGET_MINUTES: 1, RETRY_DELAY_BASE: 10000 }))
    const { calls } = stubHttps([{ status: 503, body: 'x' }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiRetryError)
    expect(err.reason).toBe('budget')
    expect(calls.length).toBeLessThan(40)
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(60000)
  })
  test('MAX_RETRY_LIMIT from the user config is honoured', async () => {
    init(baseConfig({ MAX_RETRY_LIMIT: 2 }))
    const { calls } = stubHttps([{ status: 500, body: 'x' }])
    await expect(get({ path: '/a' })).rejects.toBeInstanceOf(ApiRetryError)
    expect(calls.length).toBe(2)
  })
  test.each([408, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 530])('status %i is retried', async (status) => {
    const { calls } = stubHttps([{ status, body: 'x' }, { status: 200, body: ok }])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    expect(calls.length).toBe(2)
  })
  test.each([400, 401, 403, 404, 501, 505, 413, 422, 526, 527])('status %i is not retried', async (status) => {
    const { calls } = stubHttps([{ status, body: '{}' }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.status).toBe(status)
    expect(calls.length).toBe(1)
    expect(waits.length).toBe(0)
  })
})

describe('M6 Retry-After', () => {
  test('seconds', async () => {
    stubHttps([{ status: 429, body: '{}', headers: { 'retry-after': '7' } }, { status: 200, body: ok }])
    await get({ path: '/a' })
    expect(waits).toEqual([7000])
  })
  test('HTTP date', async () => {
    const date = new Date(clock + 12000).toUTCString()
    stubHttps([{ status: 429, body: '{}', headers: { 'retry-after': date } }, { status: 200, body: ok }])
    await get({ path: '/a' })
    // the header has a one second resolution
    expect(waits[0]).toBeGreaterThan(10999)
    expect(waits[0]).toBeLessThanOrEqual(12000)
  })
  test('a Retry-After above the per wait cap is honoured up to the ceiling', async () => {
    stubHttps([{ status: 429, body: '{}', headers: { 'retry-after': '120' } }, { status: 200, body: ok }])
    await get({ path: '/a' })
    expect(waits).toEqual([120000])
  })
  test('a Retry-After above the ceiling waits the ceiling and tries again, it does not stop', async () => {
    const { calls } = stubHttps([{ status: 429, body: '{}', headers: { 'retry-after': '600' } }, { status: 200, body: ok }])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    expect(waits).toEqual([300000])
    expect(calls.length).toBe(2)
  })
  test('a Retry-After above the ceiling forever ends only when the time budget ends', async () => {
    const { calls } = stubHttps([{ status: 429, body: '{}', headers: { 'retry-after': '600' } }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiRetryError)
    expect(err.reason).toBe('budget')
    expect(err.status).toBe(429)
    expect(calls.length).toBe(7) // 6 waits of 300 s fill the 30 minutes exactly, the 7th would pass it
    expect(waits.every((w) => w === 300000)).toBe(true)
  })
  test('the ceiling is configurable', async () => {
    init(baseConfig({ RETRY_AFTER_MAX: 700000 }))
    stubHttps([{ status: 429, body: '{}', headers: { 'retry-after': '600' } }, { status: 200, body: ok }])
    await get({ path: '/a' })
    expect(waits).toEqual([600000])
  })
  test.each(['0', '0.0004', '-5'])('Retry-After %s never makes the wait shorter than the backoff', async (value) => {
    stubHttps([{ status: 429, body: '{}', headers: { 'retry-after': value } }, { status: 200, body: ok }])
    await get({ path: '/a' })
    expect(waits).toEqual([200])
  })
  test('a Retry-After date in the past never makes the wait shorter than the backoff', async () => {
    stubHttps([{ status: 429, body: '{}', headers: { 'retry-after': new Date(clock - 60000).toUTCString() } }, { status: 200, body: ok }])
    await get({ path: '/a' })
    expect(waits).toEqual([200])
  })
  test('permanent 429 with Retry-After 0 spaces its attempts like the backoff and ends by budget', async () => {
    const { calls } = stubHttps([{ status: 429, body: '{}', headers: { 'retry-after': '0' } }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.reason).toBe('budget')
    expect(calls.length).toBeGreaterThan(40)
    expect(waits.slice(0, 4)).toEqual([200, 400, 800, 1600])
    expect(Math.max(...waits)).toBe(30000)
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(30 * 60 * 1000)
  })
  test.each(['soon', 'soon 5', '3, 7', 'in 2 minutes', '1e9', 'Infinity', 'NaN', '5 seconds'])(
    'a Retry-After that is not seconds or an HTTP date (%s) falls back to backoff', async (value) => {
      stubHttps([{ status: 429, body: '{}', headers: { 'retry-after': value } }, { status: 200, body: ok }])
      await get({ path: '/a' })
      expect(waits).toEqual([200])
    })
  test('429 is not limited by the attempt count: with limit 3 it keeps going until the budget ends', async () => {
    init(baseConfig({ MAX_RETRY_LIMIT: 3 }))
    const { calls } = stubHttps([{ status: 429, body: '{}' }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.status).toBe(429)
    expect(err.reason).toBe('budget')
    expect(calls.length).toBeGreaterThan(40)
  })
  test('with limit 6 a long 429 that then clears is a success, not a failure after seconds', async () => {
    init(baseConfig({ MAX_RETRY_LIMIT: 6 }))
    const steps: any[] = []
    for (let i = 0; i < 12; i++) { steps.push({ status: 429, body: '{}' }) }
    steps.push({ status: 200, body: ok })
    const { calls } = stubHttps(steps)
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    expect(calls.length).toBe(13)
  })
  test('other failures are counted: 429 does not use their allowance', async () => {
    init(baseConfig({ MAX_RETRY_LIMIT: 3 }))
    const { calls } = stubHttps([
      { status: 429, body: '{}' }, { status: 429, body: '{}' }, { status: 429, body: '{}' }, { status: 429, body: '{}' },
      { status: 503, body: 'x' },
    ])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.reason).toBe('attempts')
    expect(err.status).toBe(503)
    // 4 x 429, then 3 x 503
    expect(calls.length).toBe(7)
  })
  test('the 429 retry warnings still show: first, every tenth, and the give up', async () => {
    const lines: string[] = []
    jest.spyOn(console, 'warn').mockImplementation((m) => { lines.push(String(m)) })
    stubHttps([{ status: 429, body: '{}' }])
    await get({ path: '/v3/stacks/sync', qs: { sync_token: 'SECRETVALUE' } }).catch(() => undefined)
    expect(lines.some((l) => /attempt 1 /.test(l) && /status 429/.test(l))).toBe(true)
    expect(lines.some((l) => /attempt 10 /.test(l))).toBe(true)
    expect(lines.some((l) => /attempt 20 /.test(l))).toBe(true)
    expect(lines[lines.length - 1]).toMatch(/gave up.*budget/)
    expect(lines.join('\n')).not.toContain('SECRETVALUE')
  })
})

describe('M1 path', () => {
  test('every attempt sends the same path and req is not changed', async () => {
    const req: any = { path: '/v3/stacks/sync', qs: { pagination_token: 'T', limit: 100 } }
    const { calls } = stubHttps([{ status: 503, body: 'x' }, { status: 502, body: 'x' }, { status: 200, body: ok }])
    await get(req)
    expect(calls.map((c) => c.options.path)).toEqual(Array(3).fill('/v3/stacks/sync?pagination_token=T&limit=100'))
    expect(req.path).toBe('/v3/stacks/sync')
  })
  test('a path that already has a query keeps it, and the qs is added once', async () => {
    const { calls } = stubHttps([{ status: 503, body: 'x' }, { status: 200, body: ok }])
    await get({ path: '/v3/x?a=1', qs: { b: 2 } })
    expect(calls[0].options.path).toBe('/v3/x?a=1&b=2')
    expect(calls[1].options.path).toBe('/v3/x?a=1&b=2')
  })
  test('the same req object can be used for the next page', async () => {
    const req: any = { qs: { init: true } }
    const { calls } = stubHttps([{ status: 200, body: ok }])
    await get(req)
    delete req.qs.init
    req.qs.pagination_token = 'N'
    await get(req)
    expect(calls[1].options.path).toBe(`${internalConfig.contentstack.apis.sync}?pagination_token=N`)
  })
})

describe('M7 timeout and network errors', () => {
  test('a timeout does not start a second request while the first is being destroyed', async () => {
    const { calls } = stubHttps([{ hang: true }, { status: 200, body: ok }])
    const p = get({ path: '/a' })
    await flush()
    calls[0].req.timeoutCb()
    await expect(p).resolves.toEqual({ items: [] })
    await flush()
    await flush()
    expect(calls.length).toBe(2)
    expect(calls[0].req.destroyed).toBe(true)
    expect(waits.length).toBe(1)
  })
  test('timeouts that never end give a typed give-up that the connectivity check understands', async () => {
    init(baseConfig({ MAX_RETRY_LIMIT: 2 }))
    const { calls } = stubHttps([{ hang: true }])
    const p = get({ path: '/a' }).catch((e) => e)
    for (let i = 0; i < 2; i++) {
      await flush()
      calls[i].req.timeoutCb()
      await flush()
    }
    const err: any = await p
    expect(err).toBeInstanceOf(ApiRetryError)
    expect(err.code).toBe('ETIMEDOUT')
    expect(err.lastError.message).toBe('Request timeout')
    expect(netConnectivityIssues(err)).toBe(true)
  })
  test('connection reset and hang up are retried', async () => {
    const { calls } = stubHttps([
      { error: { code: 'ECONNRESET' } },
      { error: { message: 'socket hang up' } },
      { error: { code: 'ENOTFOUND' } },
      { status: 200, body: ok },
    ])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    expect(calls.length).toBe(4)
  })
  test('an error that is not a network error is not retried and is typed', async () => {
    const { calls } = stubHttps([{ error: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } }])
    const err: any = await get({ path: '/v3/stacks/sync', qs: { sync_token: 'T' } }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID')
    expect(err.lastError.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID')
    expect(err.kind).toBe('sync')
    expect(err.path).toBe('/v3/stacks/sync')
    expect(calls.length).toBe(1)
  })
  test('request() throwing synchronously is typed too', async () => {
    _setApiHooks({ request: () => { throw new Error('boom') } })
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.lastError.message).toBe('boom')
  })
  test('netConnectivityIssues tolerates no error and plain api errors', () => {
    expect(netConnectivityIssues(undefined)).toBe(false)
    expect(netConnectivityIssues(new ApiError('x', { kind: 'sync', path: '/a', status: 422 }))).toBe(false)
  })
})

describe('M8 and M12 typed errors', () => {
  test('empty and HTML 200 bodies are retried, then end with EBADBODY as the last error', async () => {
    for (const body of ['', '<html>', 'null garbage']) {
      const { calls } = stubHttps([{ status: 200, body }])
      const err: any = await get({ path: '/a' }).catch((e) => e)
      expect(err).toBeInstanceOf(ApiRetryError)
      expect(err.lastError.code).toBe('EBADBODY')
      expect(calls.length).toBe(40)
      jest.restoreAllMocks()
    }
  })
  test('a bad body on a 200 that then succeeds is a transient failure', async () => {
    const { calls } = stubHttps([{ status: 200, body: '<html>' }, { status: 200, body: ok }])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    expect(calls.length).toBe(2)
  })
  test('3xx rejects and is not retried', async () => {
    const { calls } = stubHttps([{ status: 301, body: '' }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.code).toBe('EREDIRECT')
    expect(err.status).toBe(301)
    expect(calls.length).toBe(1)
  })
  test('413 carries status and kind', async () => {
    stubHttps([{ status: 413, body: 'Request Entity Too Large' }])
    const err: any = await get({ path: internalConfig.contentstack.apis.sync, qs: { limit: 100 } }).catch((e) => e)
    expect(err.status).toBe(413)
    expect(err.kind).toBe('sync')
    expect(err.errorCode).toBeUndefined()
    expect(err.body).toBe('Request Entity Too Large')
    expect(err.path).toBe(internalConfig.contentstack.apis.sync)
  })
  test('422 with another code is a plain ApiError, kind content_type', async () => {
    stubHttps([{ status: 422, body: JSON.stringify({ error_code: 123, error_message: 'nope', errors: { a: ['b'] } }) }])
    const err: any = await get({ path: `${internalConfig.contentstack.apis.content_types}blog` }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err).not.toBeInstanceOf(InvalidTokenParameterError)
    expect(err.errorCode).toBe(123)
    expect(err.kind).toBe('content_type')
    expect(err.message).toContain('nope')
  })
  test.each([
    ['a 422', [{ status: 422, body: '{}' }]],
    ['a give up after 503', [{ status: 503, body: 'x' }]],
    ['a give up after ECONNRESET', [{ error: { code: 'ECONNRESET' } }]],
  ])('error objects carry no token (%s)', async (_name, steps: any) => {
    stubHttps(steps)
    const err: any = await get({ path: '/v3/stacks/sync', qs: { sync_token: 'SECRETVALUE' } }).catch((e) => e)
    const all = [util.inspect(err, { depth: 8 }), JSON.stringify(err), String(err.stack), err.message]
    for (const text of all) {
      expect(text).not.toContain('SECRETVALUE')
      expect(text).not.toContain('TOKEN')
      expect(text).not.toContain('api.example.test')
    }
  })
  test('the stored body is cut to 4 KB', async () => {
    stubHttps([{ status: 422, body: 'y'.repeat(50000) }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.body.length).toBe(4096)
  })
  test('a 3xx error carries the Location header', async () => {
    stubHttps([{ status: 302, body: '', headers: { location: 'https://elsewhere.test/x' } }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.location).toBe('https://elsewhere.test/x')
  })
})

describe('M13 error 141', () => {
  const body = (errors: any) => JSON.stringify({ error_code: 141, error_message: 'bad', errors })
  test('names the pagination_token', async () => {
    const { calls } = stubHttps([{ status: 422, body: body({ pagination_token: ['is not valid.'] }) }])
    const err: any = await get({ path: '/v3/stacks/sync', qs: { pagination_token: 'x' } }).catch((e) => e)
    expect(err).toBeInstanceOf(InvalidTokenParameterError)
    expect(err.parameter).toBe('pagination_token')
    expect(err.parameters).toEqual(['pagination_token'])
    expect(err.errorCode).toBe(141)
    expect(err.status).toBe(422)
    expect(calls.length).toBe(1)
  })
  test('names the sync_token', async () => {
    stubHttps([{ status: 422, body: body({ sync_token: ['is not valid.'] }) }])
    const err: any = await get({ path: '/v3/stacks/sync' }).catch((e) => e)
    expect(err.parameter).toBe('sync_token')
  })
  test('another parameter is reported as the first name; no errors object is safe', async () => {
    stubHttps([{ status: 422, body: body({ locale: ['x'] }) }])
    expect(((await get({ path: '/a' }).catch((e) => e)) as any).parameter).toBe('locale')
    jest.restoreAllMocks()
    stubHttps([{ status: 422, body: body(undefined) }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err).toBeInstanceOf(InvalidTokenParameterError)
    expect(err.parameter).toBeUndefined()
  })
  test('141 with a status other than 422 is a plain ApiError', async () => {
    stubHttps([{ status: 400, body: body({ sync_token: ['x'] }) }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err).not.toBeInstanceOf(InvalidTokenParameterError)
    expect(err.errorCode).toBe(141)
  })
})

describe('M19 encoding', () => {
  const buf = Buffer.from(ok)
  test('the request asks for gzip', async () => {
    const { calls } = stubHttps([{ status: 200, body: ok }])
    await get({ path: '/a' })
    expect(calls[0].options.headers['Accept-Encoding']).toBe('gzip')
  })
  test.each([
    ['gzip', zlib.gzipSync(buf)],
    ['deflate', zlib.deflateSync(buf)],
    ['deflate', zlib.deflateRawSync(buf)],
    ['br', (zlib as any).brotliCompressSync(buf)],
    ['identity', buf],
  ])('decodes %s', async (encoding, body) => {
    stubHttps([{ status: 200, body, headers: { 'content-encoding': encoding } }])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
  })
  test('a gzip error body is decoded too', async () => {
    stubHttps([{ status: 422, body: zlib.gzipSync(Buffer.from(JSON.stringify({ error_code: 141, errors: { sync_token: ['x'] } }))), headers: { 'content-encoding': 'gzip' } }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err).toBeInstanceOf(InvalidTokenParameterError)
  })
  test('a multi byte character split over chunks survives (body is joined before decoding)', async () => {
    const whole = Buffer.from(JSON.stringify({ title: 'h\u00e9llo \u2713' }))
    // cut inside the two byte character and inside the three byte character
    const e = whole.indexOf(0xc3) + 1
    const t = whole.indexOf(0xe2) + 1
    stubHttps([{ status: 200, chunks: [whole.slice(0, e), whole.slice(e, t + 1), whole.slice(t + 1)] }])
    await expect(get({ path: '/a' })).resolves.toEqual({ title: 'h\u00e9llo \u2713' })
  })
  test('a list of encodings is undone from right to left', async () => {
    stubHttps([{ status: 200, body: zlib.gzipSync(zlib.deflateSync(buf)), headers: { 'content-encoding': 'deflate, gzip' } }])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
  })
  test('broken gzip is retried as a transient fault, an unknown encoding is final', async () => {
    const { calls } = stubHttps([{ status: 200, body: 'not gzip', headers: { 'content-encoding': 'gzip' } }, { status: 200, body: ok }])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    expect(calls.length).toBe(2)
    jest.restoreAllMocks()
    stubHttps([{ status: 200, body: ok, headers: { 'content-encoding': 'zstd' } }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.code).toBe('EDECODE')
  })
  test('a response above the size cap is refused with ETOOLARGE and not retried', async () => {
    init(baseConfig({ MAX_RESPONSE_MB: 1 }))
    const { calls } = stubHttps([{ status: 200, body: Buffer.alloc(1024 * 1024 + 1, 97) }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.code).toBe('ETOOLARGE')
    expect(calls.length).toBe(1)
  })
  test('a small gzip body that expands above the cap is refused', async () => {
    init(baseConfig({ MAX_RESPONSE_MB: 1 }))
    stubHttps([{ status: 200, body: zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024, 97)), headers: { 'content-encoding': 'gzip' } }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.code).toBe('ETOOLARGE')
  })
})


describe('A1 status before decoding', () => {
  test.each([
    ['503 with an empty body and gzip', { status: 503, body: '', headers: { 'content-encoding': 'gzip' } }],
    ['503 with an HTML body and gzip', { status: 503, body: '<html>', headers: { 'content-encoding': 'gzip' } }],
    ['429 with gzip, br', { status: 429, body: 'x', headers: { 'content-encoding': 'gzip, br' } }],
    ['200 with a truncated gzip body', { status: 200, body: zlib.gzipSync(Buffer.from(ok)).slice(0, 8), headers: { 'content-encoding': 'gzip' } }],
  ])('%s is retried', async (_name, step: any) => {
    const { calls } = stubHttps([step, { status: 200, body: ok }])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    expect(calls.length).toBe(2)
  })
  test('a 404 with a corrupt encoded body is final and keeps its status', async () => {
    const { calls } = stubHttps([{ status: 404, body: 'zz', headers: { 'content-encoding': 'gzip' } }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.status).toBe(404)
    expect(calls.length).toBe(1)
  })
})

describe('B4 config validation', () => {
  const warns = () => jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  test('two bad values together can not loop for ever, nor sleep NaN or a negative time', async () => {
    const w = warns()
    init(baseConfig({ MAX_RETRY_LIMIT: 'abc', RETRY_DELAY_BASE: 'abc', RETRY_DELAY_MAX: 'abc', RETRY_BUDGET_MINUTES: 'abc' }))
    const { calls } = stubHttps([{ status: 503, body: 'x' }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiRetryError)
    expect(calls.length).toBe(40)
    expect(waits.every((v) => Number.isFinite(v) && v > 0)).toBe(true)
    // one warning per bad key, at init
    expect(w.mock.calls.filter((c) => /RETRY_DELAY_BASE|MAX_RETRY_LIMIT|RETRY_DELAY_MAX|RETRY_BUDGET_MINUTES/.test(String(c[0]))).length).toBe(4)
  })
  test.each([
    ['MAX_RETRY_LIMIT', Infinity], ['MAX_RETRY_LIMIT', -1], ['MAX_RETRY_LIMIT', 0], ['MAX_RETRY_LIMIT', 'x'],
    ['RETRY_DELAY_BASE', -100], ['RETRY_DELAY_BASE', NaN], ['RETRY_DELAY_MAX', -5], ['RETRY_BUDGET_MINUTES', -1],
    ['RETRY_BUDGET_MINUTES', Infinity], ['TIMEOUT', -1], ['TIMEOUT', NaN], ['RETRY_AFTER_MAX', -1],
  ])('%s = %p falls back to the default with one warning', async (key, value) => {
    const w = warns()
    init(baseConfig({ [key as string]: value }))
    const mine = w.mock.calls.filter((c) => String(c[0]).includes(key as string))
    expect(mine.length).toBe(1)
    const { calls } = stubHttps([{ status: 503, body: 'x' }])
    await get({ path: '/a' }).catch(() => undefined)
    expect(calls.length).toBe(key === 'MAX_RETRY_LIMIT' ? 40 : calls.length)
    expect(waits.every((v) => Number.isFinite(v) && v > 0)).toBe(true)
    if (key === 'TIMEOUT') {
      expect(calls[0].options.timeout).toBe(30000)
    }
  })
  test('numbers as strings and an absent key are fine and do not warn', () => {
    const w = warns()
    init(baseConfig({ MAX_RETRY_LIMIT: '7', RETRY_DELAY_BASE: undefined, TIMEOUT: null }))
    expect(w).not.toHaveBeenCalled()
  })
  test('TIMEOUT from the config reaches the request', async () => {
    init(baseConfig({ TIMEOUT: 12345 }))
    const { calls } = stubHttps([{ status: 200, body: ok }])
    await get({ path: '/a' })
    expect(calls[0].options.timeout).toBe(12345)
  })
})

describe('B3 visible retry log', () => {
  test('first retry, every tenth, and the give up, without query or token', async () => {
    const lines: string[] = []
    jest.spyOn(console, 'warn').mockImplementation((m) => { lines.push(String(m)) })
    stubHttps([{ status: 503, body: 'x' }])
    await get({ path: '/v3/stacks/sync', qs: { sync_token: 'SECRETVALUE' } }).catch(() => undefined)
    const retryLines = lines.filter((l) => /retry|Retry|gave up/.test(l))
    // attempts 1, 10, 20, 30 and the give up at 40
    expect(retryLines.length).toBe(5)
    expect(retryLines[0]).toMatch(/attempt 1 /)
    expect(retryLines[1]).toMatch(/attempt 10 /)
    expect(retryLines[4]).toMatch(/gave up/)
    for (const l of retryLines) {
      expect(l).toMatch(/status 503/)
      expect(l).toMatch(/elapsed/)
      expect(l).not.toContain('SECRETVALUE')
      expect(l).not.toContain('?')
    }
  })
  test('a network error line names the code', async () => {
    const lines: string[] = []
    jest.spyOn(console, 'warn').mockImplementation((m) => { lines.push(String(m)) })
    stubHttps([{ error: { code: 'ECONNRESET' } }, { status: 200, body: ok }])
    await get({ path: '/a' })
    expect(lines.some((l) => /ECONNRESET/.test(l))).toBe(true)
  })
})

describe('C3 settle once on every transport path', () => {
  test('an error in the middle of the body is retried', async () => {
    const { calls } = stubHttps([
      { status: 200, chunks: [Buffer.from('{"it'), Buffer.from('ems":[]}')], resError: { code: 'ECONNRESET' } },
      { status: 200, body: ok },
    ])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    expect(calls.length).toBe(2)
  })
  test('a close without end is retried as a connection reset', async () => {
    const { calls } = stubHttps([{ status: 200, body: '{"it', closeEarly: true }, { status: 200, body: ok }])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    expect(calls.length).toBe(2)
  })
  test('a timeout after the first chunk is retried and starts no extra request', async () => {
    const { calls } = stubHttps([{ status: 200, chunks: [Buffer.from('{"it'), Buffer.from('ems":[]}')], timeoutAfterChunk: true }, { status: 200, body: ok }])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    await flush()
    expect(calls.length).toBe(2)
    expect(calls[0].req.destroyed).toBe(true)
  })
  test('an error after the end does not change a result that was already given', async () => {
    const { calls } = stubHttps([{ status: 200, body: ok, afterEnd: 'error' }])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    await flush()
    expect(calls.length).toBe(1)
    expect(waits.length).toBe(0)
  })
  test('a timeout after the end does not change a result that was already given', async () => {
    const { calls } = stubHttps([{ status: 200, body: ok, afterEnd: 'timeout' }])
    await expect(get({ path: '/a' })).resolves.toEqual({ items: [] })
    await flush()
    expect(calls.length).toBe(1)
  })
  test('an error after a final error status does not turn it into a retry', async () => {
    const { calls } = stubHttps([{ status: 422, body: '{}', afterEnd: 'error' }])
    const err: any = await get({ path: '/a' }).catch((e) => e)
    expect(err.status).toBe(422)
    await flush()
    expect(calls.length).toBe(1)
  })
})
