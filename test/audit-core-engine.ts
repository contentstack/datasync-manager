/* Audit tests for the engine: M2, M3, M4, M10, M11, M14, M15, M20. Fakes only, no network, no port. */
import * as fs from 'fs'
import * as path from 'path'
import { asset, boot, deferred, entry, entryDeleted, waitFor } from './dummy/audit-core-harness'
// marked 17 is ESM only and jest cannot load it here. The tests do not render markdown.
jest.mock('marked', () => ({ __esModule: true, default: { marked: (s) => s } }))

const core = () => require('../src/core/index')
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms))
const empty = (extra) => ({ items: [], ...extra })
const savedEnv = { NODE_ENV: process.env.NODE_ENV, SYNC_ENV: process.env.SYNC_ENV }

const procEvents = ['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection', 'exit']
const procBefore: any = {}
beforeEach(() => { procEvents.forEach((e) => { procBefore[e] = process.listeners(e as any).slice() }) })
afterEach(() => {
  procEvents.forEach((e) => process.listeners(e as any).forEach((l) => {
    if (procBefore[e].indexOf(l) === -1) { process.removeListener(e as any, l as any) }
  }))
  jest.restoreAllMocks()
  process.env.NODE_ENV = savedEnv.NODE_ENV
  if (savedEnv.SYNC_ENV === undefined) { delete process.env.SYNC_ENV } else { process.env.SYNC_ENV = savedEnv.SYNC_ENV }
  delete process.env.TOKEN_PATH
})

describe('M2: the in progress flag is cleared on every failure', () => {
  test.each([
    ['raw body', { error_code: 999, error_message: 'bad' }],
    ['Error object', Object.assign(new Error('boom'), { status: 500 })],
    ['undefined', undefined],
  ])('a rejected sync request (%s) does not stop later syncs', async (_name, rejection) => {
    const pages: any = { init: empty({ sync_token: 'S1' }), S1: () => Promise.reject(rejection) }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0 } } })
    await h.start()
    let failure: any = 'none'
    try { await core().poke() } catch (e) { failure = e }
    expect(failure).toBe(rejection)
    // the next notification must start a sync
    pages.S1 = empty({ sync_token: 'S2' })
    const before = h.get.mock.calls.length
    await core().poke()
    expect(h.get.mock.calls.length).toBe(before + 1)
  })

  test('a rejected sync request is emitted as sync-error', async () => {
    const pages: any = { init: empty({ sync_token: 'S1' }), S1: () => Promise.reject({ error_code: 999 }) }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0 } } })
    await h.start()
    const emitted = jest.fn()
    h.sm.notifications.on('sync-error', emitted)
    await expect(core().poke()).rejects.toEqual({ error_code: 999 })
    expect(emitted).toHaveBeenCalledTimes(1)
  })

  test('a failed content type call (non network error) does not stop later syncs', async () => {
    const pages: any = { init: empty({ sync_token: 'S1' }), S1: { items: [entry('blog', 'e1')], sync_token: 'S2' } }
    let fail = true
    const h = await boot({ pages, schema: (uid) => fail ? Promise.reject({ error_code: 422 }) : Promise.resolve({ content_type: { uid } }),
      config: { syncManager: { cooloff: 0 } } })
    await h.start()
    await expect(core().poke()).rejects.toEqual({ error_code: 422 })
    fail = false
    await core().poke()
    await waitFor(() => h.calls.publish.length === 1)
    expect(h.calls.publish.length).toBe(1)
  })
})

describe('M3 and M10 and M11: the token follows stored work only', () => {
  test('M3: the checkpoint file is not written for pages that are fetched but not stored', async () => {
    const gate = deferred()
    const pages = {
      P1: { items: [entry('blog', 'e2')], sync_token: 'S1' },
      init: { items: [entry('blog', 'e1')], pagination_token: 'P1' },
    }
    const h = await boot({ pages, store: { publish: (d) => d.uid === 'e1' ? gate.promise : Promise.resolve() } })
    await h.start()
    await settle()
    expect(h.checkpoint()).toBeUndefined()
    expect(h.token()).toBeUndefined()
    gate.resolve()
    await waitFor(() => h.token() && h.token().token === 'S1' && h.checkpoint() && h.checkpoint().token === 'S1')
    expect(h.token()).toMatchObject({ name: 'sync_token', token: 'S1' })
    expect(h.checkpoint()).toMatchObject({ name: 'sync_token', token: 'S1' })
  })

  test('M3: a page with no items still updates the token', async () => {
    const pages = { P1: empty({ sync_token: 'S1' }), init: empty({ pagination_token: 'P1' }) }
    const h = await boot({ pages })
    await h.start()
    await waitFor(() => h.token() && h.token().token === 'S1')
    expect(h.token()).toMatchObject({ name: 'sync_token', token: 'S1' })
  })

  test('M10 (halt): a failed write stops the token and is saved to the failed items file', async () => {
    const pages = {
      P1: { items: [entry('blog', 'e4')], sync_token: 'S1' },
      init: { items: [entry('blog', 'e1'), entry('blog', 'e2'), entry('blog', 'e3')], pagination_token: 'P1' },
    }
    const h = await boot({ pages, config: { syncManager: { onItemFailure: 'halt', itemRetries: 0 } },
      store: { publish: (d) => d.uid === 'e2' ? Promise.reject(new Error('db down')) : Promise.resolve() } })
    await h.start()
    await waitFor(() => h.calls.publish.length === 4)
    const failedFile = path.join(h.dir, 'unprocessible', 'failed.json')
    await waitFor(() => fs.existsSync(failedFile))
    await settle()
    expect(h.token()).toBeUndefined()
    expect(h.checkpoint()).toBeUndefined()
    const saved = JSON.parse(fs.readFileSync(failedFile, 'utf8'))
    expect(JSON.stringify(saved)).toContain('db down')
    expect(JSON.stringify(saved)).toContain('e2')
  })

  test('M10 (halt): saveFailedItems false writes no file, the token still stops', async () => {
    const pages = { init: { items: [entry('blog', 'e1')], sync_token: 'S1' } }
    const h = await boot({ pages, config: { syncManager: { saveFailedItems: false, onItemFailure: 'halt', itemRetries: 0 } },
      store: { publish: () => Promise.reject(new Error('db down')) } })
    await h.start()
    await waitFor(() => h.calls.publish.length === 1)
    await settle()
    expect(h.token()).toBeUndefined()
    expect(fs.existsSync(path.join(h.dir, 'unprocessible', 'failed.json'))).toBe(false)
  })

  test('M11: the token is not saved before every item of its page is stored', async () => {
    const gate = deferred()
    const pages = { init: { items: [entry('blog', 'e1'), asset('a1')], sync_token: 'S1' } }
    const h = await boot({ pages, schema: (uid) => gate.promise.then(() => ({ content_type: { uid } })) })
    const started = h.start()
    await waitFor(() => h.calls.publish.length === 1)
    await settle()
    expect(h.calls.publish[0].uid).toBe('a1')
    expect(h.token()).toBeUndefined()
    gate.resolve()
    await started
    await waitFor(() => h.calls.publish.length === 2)
    await waitFor(() => !!h.token())
    expect(h.calls.publish.map((d) => d.uid)).toEqual(['a1', 'e1'])
    expect(h.token()).toMatchObject({ name: 'sync_token', token: 'S1' })
  })
})

describe('M3: the live loop continues from the newest fetched token, not from the files', () => {
  test('a poke while the store write is pending sends the fetched token', async () => {
    const gate = deferred()
    const pages: any = { S1: empty({ sync_token: 'S2' }), init: { items: [entry('blog', 'e1')], sync_token: 'S1' } }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0 } }, store: { publish: () => gate.promise } })
    await h.start()
    expect(h.token()).toBeUndefined()
    await core().poke()
    expect(h.requests[h.requests.length - 1].qs.sync_token).toBe('S1')
    gate.resolve()
  })

  test('after a failed write the token file is frozen and a poke still sends the fetched token', async () => {
    const pages: any = { S1: empty({ sync_token: 'S2' }), init: { items: [entry('blog', 'e1')], sync_token: 'S1' } }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0 } },
      store: { publish: () => Promise.reject(new Error('db down')) } })
    await h.start()
    await waitFor(() => h.calls.publish.length === 1)
    await settle()
    expect(h.token()).toBeUndefined()
    await core().poke()
    expect(h.requests[h.requests.length - 1].qs.sync_token).toBe('S1')
  })
})

describe('M14: the saved token kind decides the request parameter', () => {
  const writeCheckpoint = (dir, body) => fs.writeFileSync(path.join(dir, '.checkpoint'), JSON.stringify(body))

  test('a pagination token is sent as pagination_token', async () => {
    const h = await boot({ pages: { P9: empty({ sync_token: 'S2' }) }, config: { checkpoint: { enabled: true } } })
    writeCheckpoint(h.dir, { name: 'pagination_token', token: 'P9' })
    await h.start()
    expect(h.requests[0].qs.pagination_token).toBe('P9')
    expect(h.requests[0].qs.sync_token).toBeUndefined()
  })

  test('a file without a kind keeps the old meaning (sync_token)', async () => {
    const h = await boot({ pages: { S9: empty({ sync_token: 'S10' }) }, config: { checkpoint: { enabled: true } } })
    writeCheckpoint(h.dir, { token: 'S9' })
    await h.start()
    expect(h.requests[0].qs.sync_token).toBe('S9')
  })
})

describe('M4: initial sync failure and listener order', () => {
  test('a failure during the initial sync rejects start() and is emitted', async () => {
    const h = await boot({ pages: { init: () => Promise.reject({ error_code: 500 }) } })
    const emitted = jest.fn()
    h.sm.notifications.on('sync-error', emitted)
    await expect(h.start()).rejects.toEqual({ error_code: 500 })
    expect(emitted).toHaveBeenCalledTimes(1)
  })

  test('default order: the listener starts after the initial sync', async () => {
    const h = await boot({ pages: { init: empty({ sync_token: 'S1' }) } })
    await h.start()
    expect(h.order).toEqual(['get', 'listener.start'])
  })

  test('startListenerBeforeSync true: the listener starts first', async () => {
    const h = await boot({ pages: { init: empty({ sync_token: 'S1' }) }, config: { syncManager: { startListenerBeforeSync: true } } })
    await h.start()
    expect(h.order).toEqual(['listener.start', 'get'])
  })
})

describe('M4: a notification during the initial sync (listener first)', () => {
  test('it runs one more sync after the initial sync ends', async () => {
    const gate = deferred()
    const pages: any = { S1: empty({ sync_token: 'S2' }), init: () => gate.promise.then(() => empty({ sync_token: 'S1' })) }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0, startListenerBeforeSync: true } } })
    const started = h.start()
    await waitFor(() => !!h.notify())
    await h.notify()()
    gate.resolve()
    await started
    await waitFor(() => h.requests.length === 2)
    expect(h.requests[1].qs.sync_token).toBe('S1')
  })
})

describe('M15: delete and unpublish events need no schema', () => {
  test('two deletes for a removed content type do not fetch its schema', async () => {
    const pages = { init: { items: [entryDeleted('gone', 'd1'), entryDeleted('gone', 'd2')], sync_token: 'S1' } }
    const h = await boot({ pages, schema: () => Promise.reject({ error_code: 422 }) })
    await h.start()
    await waitFor(() => h.calls.delete.length === 2)
    expect(h.calls.delete.map((d) => d.uid)).toEqual(['d1', 'd2'])
    expect(h.requests.filter((r) => r.path).length).toBe(0)
  })
})

describe('M20: environment', () => {
  const run = async (backwardCompatibility, environment) => {
    process.env.NODE_ENV = 'node-env'
    const pages: any = { init: empty({ sync_token: 'S1' }), S1: empty({ sync_token: 'S2' }) }
    const config: any = { syncManager: { cooloff: 0 } }
    if (backwardCompatibility !== undefined) { config.syncManager.backwardCompatibility = backwardCompatibility }
    const h = await boot({ pages, environment, config })
    process.env.SYNC_ENV = 'sync-env'
    await h.start()
    await core().poke()

    return h.requests.map((r) => r.qs.environment)
  }
  test('default (true) keeps the two different rules', async () => {
    expect(await run(undefined, undefined)).toEqual(['node-env', 'sync-env'])
    expect(await run(true, 'cfg')).toEqual(['cfg', 'sync-env'])
  })
  test('false uses one rule: config, SYNC_ENV, NODE_ENV, development', async () => {
    expect(await run(false, undefined)).toEqual(['sync-env', 'sync-env'])
    expect(await run(false, 'cfg')).toEqual(['cfg', 'cfg'])
  })
})

// Plain Error objects with the names and fields of the api classes, so that these tests do not depend on api.ts.
const fakeErr = (name, props) => Object.assign(new Error(name), { name }, props)

describe('typed API errors (follow-up)', () => {
  const info = { kind: 'sync', path: '/v3/stacks/sync' }
  const makers = {
    ApiError: () => fakeErr('ApiError', { ...info, status: 400 }),
    ApiRetryError: () => fakeErr('ApiRetryError', { ...info, reason: 'attempts' }),
    InvalidTokenParameterError: () => fakeErr('InvalidTokenParameterError', { ...info, status: 422, errorCode: 141, parameter: 'pagination_token' }),
  }

  test.each(Object.keys(makers))('%s: poke rejects with it, the flag is cleared, no full sync is started', async (name) => {
    const error = makers[name]()
    const pages: any = { init: empty({ sync_token: 'S1' }), S1: () => Promise.reject(error) }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0 } } })
    await h.start()
    await expect(core().poke()).rejects.toBe(error)
    pages.S1 = empty({ sync_token: 'S2' })
    const before = h.get.mock.calls.length
    await core().poke()
    expect(h.get.mock.calls.length).toBe(before + 1)
    expect(h.requests.filter((r, i) => i > 0 && r.qs.init).length).toBe(0)
  })

  test('error 141 is emitted with the token parameter name and nothing restarts from a full sync', async () => {
    const error = makers.InvalidTokenParameterError()
    const pages: any = { init: empty({ sync_token: 'S1' }), S1: () => Promise.reject(error) }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0 } } })
    await h.start()
    const emitted = jest.fn()
    h.sm.notifications.on('sync-error', emitted)
    await expect(core().poke()).rejects.toBe(error)
    expect(emitted).toHaveBeenCalledWith(error, { tokenParameter: 'pagination_token' })
    expect(h.requests.length).toBe(2)
  })

  test('error 141 on a saved pagination token rejects start()', async () => {
    const error = makers.InvalidTokenParameterError()
    const h = await boot({ pages: { P9: () => Promise.reject(error) }, config: { checkpoint: { enabled: true } } })
    fs.writeFileSync(path.join(h.dir, '.checkpoint'), JSON.stringify({ name: 'pagination_token', token: 'P9' }))
    const emitted = jest.fn()
    h.sm.notifications.on('sync-error', emitted)
    await expect(h.start()).rejects.toBe(error)
    expect(h.requests[0].qs.pagination_token).toBe('P9')
    expect(emitted).toHaveBeenCalledWith(error, { tokenParameter: 'pagination_token' })
  })
})

describe('M15 (follow-up): a publish event for a removed content type does not block the sync', () => {
  const ctError = (status, errorCode?) => fakeErr('ApiError', { kind: 'content_type', path: '/v3/content_types/gone', status, errorCode })
  const gonePage = { init: { items: [entry('gone', 'g1'), entryDeleted('gone', 'd1'), entry('gone', 'g2'), entry('gone', 'g3'), entry('blog', 'b1')], sync_token: 'S1' } }
  const schemaFor = (err) => (uid) => uid === 'gone' ? Promise.reject(err) : Promise.resolve({ content_type: { uid } })

  test('422 with code 118: publishes are skipped and all recorded, the delete is applied, the token moves', async () => {
    const h = await boot({ pages: gonePage, schema: schemaFor(ctError(422, 118)) })
    await h.start()
    await waitFor(() => h.token() && h.token().token === 'S1')
    await waitFor(() => h.calls.delete.length === 1)
    expect(h.calls.publish.map((d) => d.uid)).toEqual(['b1'])
    expect(h.calls.delete.map((d) => d.uid)).toEqual(['d1'])
    const saved = JSON.parse(fs.readFileSync(path.join(h.dir, 'unprocessible', 'failed.json'), 'utf8'))
    expect(saved.map((r) => r.data.uid).sort()).toEqual(['g1', 'g2', 'g3'])
    expect(h.logSpy[3]).toHaveBeenCalled()
  })

  test.each([[422, 901], [422, undefined], [404, undefined]])('status %i code %s is not "gone": the page fails and the token stays', async (status, code) => {
    const error = ctError(status, code)
    const h = await boot({ pages: gonePage, schema: schemaFor(error) })
    await expect(h.start()).rejects.toBe(error)
    expect(h.token()).toBeUndefined()
    expect(h.calls.delete.length).toBe(0)
  })

  test('a retry error is not "gone"', async () => {
    const retry = fakeErr('ApiRetryError', { kind: 'content_type', path: '/v3/content_types/gone', status: 422, errorCode: 118 })
    const h = await boot({ pages: gonePage, schema: schemaFor(retry), config: { syncManager: { retryInitialSync: false } } })
    await expect(h.start()).rejects.toBe(retry)
  })
})

describe('R5: item failures (onItemFailure)', () => {
  const pages = { init: { items: [entry('blog', 'e1'), entry('blog', 'e2'), entry('blog', 'e3')], sync_token: 'S1' } }
  const cfg = (extra = {}) => ({ syncManager: { itemRetryDelay: 1, ...extra } })

  test('record (default): the item is retried, written to the failed items file, the token moves', async () => {
    const h = await boot({ pages, config: cfg(), store: { publish: (d) => d.uid === 'e2' ? Promise.reject(new Error('db down')) : Promise.resolve() } })
    await h.start()
    await waitFor(() => h.token() && h.token().token === 'S1')
    expect(h.calls.publish.filter((d) => d.uid === 'e2').length).toBe(3)
    const saved = JSON.parse(fs.readFileSync(path.join(h.dir, 'unprocessible', 'failed.json'), 'utf8'))
    expect(saved.length).toBe(1)
    expect(saved[0].data.uid).toBe('e2')
    expect(h.token()).toMatchObject({ token: 'S1' })
  })

  test('record: an item that works on a retry is not recorded', async () => {
    let n = 0
    const h = await boot({ pages, config: cfg(), store: { publish: (d) => (d.uid === 'e2' && n++ < 1) ? Promise.reject(new Error('blip')) : Promise.resolve() } })
    await h.start()
    await waitFor(() => h.token() && h.token().token === 'S1')
    expect(fs.existsSync(path.join(h.dir, 'unprocessible', 'failed.json'))).toBe(false)
  })

  test('record: a failing updateContentType counts as an item failure', async () => {
    const h = await boot({ pages, config: cfg({ itemRetries: 0 }), store: { updateContentType: () => Promise.reject(new Error('schema write')) } })
    await h.start()
    await waitFor(() => fs.existsSync(path.join(h.dir, 'unprocessible', 'failed.json')))
    await waitFor(() => h.token() && h.token().token === 'S1')
    expect(h.token()).toMatchObject({ token: 'S1' })
  })

  test('halt: the token is frozen after a failed item', async () => {
    const h = await boot({ pages, config: cfg({ onItemFailure: 'halt', itemRetries: 0 }), store: { publish: (d) => d.uid === 'e2' ? Promise.reject(new Error('db down')) : Promise.resolve() } })
    await h.start()
    await waitFor(() => h.calls.publish.length === 3)
    await settle()
    expect(h.token()).toBeUndefined()
  })
})

describe('R6: a late schema answer of a failed page is dropped', () => {
  test('publish, delete, publish: the delete is the last operation on the entry', async () => {
    const slow = deferred()
    let fail = true
    const pages: any = {
      S1: { items: [entry('a', 'a1'), entry('b', 'b1')], sync_token: 'S2' },
      S2: { items: [entryDeleted('b', 'b1')], sync_token: 'S3' },
      init: empty({ sync_token: 'S1' }),
    }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0 } }, schema: (uid) => {
      if (uid === 'a') { return fail ? Promise.reject(new Error('503')) : Promise.resolve({ content_type: { uid } }) }
      if (fail) { return slow.promise.then(() => ({ content_type: { uid } })) }

      return Promise.resolve({ content_type: { uid } })
    } })
    await h.start()
    await core().poke().catch(() => undefined)
    fail = false
    await core().poke()
    await settle(50)
    await core().poke()
    await settle(100)
    slow.resolve()
    await settle(200)
    const seq: any[] = []
    h.store.publish.mock.calls.forEach((c, i) => seq.push(['publish', c[0].uid, h.store.publish.mock.invocationCallOrder[i]]))
    h.store.delete.mock.calls.forEach((c, i) => seq.push(['delete', c[0].uid, h.store.delete.mock.invocationCallOrder[i]]))
    seq.sort((x, y) => x[2] - y[2])
    const forB = seq.filter((x) => x[1] === 'b1').map((x) => x[0])
    expect(forB[forB.length - 1]).toBe('delete')
  })
})

describe('R7: two syncs never run at once', () => {
  test('pokes during and after the cooloff do not overlap', async () => {
    let inflight = 0
    let max = 0
    let n = 1
    const pages = new Proxy({ init: empty({ sync_token: 'S1' }) }, {
      get: (t, key) => key === 'init' ? t.init : () => {
        inflight++
        max = Math.max(max, inflight)

        return new Promise((r) => setTimeout(() => { inflight--; r(empty({ sync_token: 'S' + (++n) })) }, 300))
      },
    })
    const h = await boot({ pages, config: { syncManager: { cooloff: 100 } } })
    await h.start()
    await core().poke()
    const second = core().poke()
    await settle(150)
    const third = core().poke()
    await Promise.all([second, third])
    await settle(500)
    expect(max).toBe(1)
  })
})

describe('R8: first request after a failed initial sync with the listener started first', () => {
  test('the next poke repeats the initial request (init and filters)', async () => {
    let fail = true
    const pages: any = {
      S1: empty({ sync_token: 'S2' }),
      init: () => fail ? Promise.reject(new Error('503')) : Promise.resolve(empty({ sync_token: 'S1' })),
    }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0, startListenerBeforeSync: true, filters: { content_type_uid: ['blog'] } } } })
    await expect(h.start()).rejects.toThrow('503')
    fail = false
    await core().poke()
    expect(h.requests[1].qs.init).toBe(true)
    expect(h.requests[1].qs.content_type_uid).toBe('blog')
  })
})

describe('R9: a ledger problem does not block the checkpoint file', () => {
  test('.checkpoint is written although the ledger cannot be read', async () => {
    const h = await boot({ pages: { init: { items: [entry('blog', 'e1')], sync_token: 'S1' } } })
    fs.writeFileSync(path.join(h.dir, '.ledger'), 'not json')
    await h.start()
    await waitFor(() => !!h.checkpoint())
    expect(h.checkpoint()).toMatchObject({ token: 'S1' })
  })
})

describe('N1: a retry gets a fresh copy of the item', () => {
  test('a store that changes its input and fails once does not corrupt the retry', async () => {
    const item: any = entry('blog', 'e1')
    item.data.author = [{ uid: 't1' }]
    const seen: any[] = []
    let n = 0
    const store = {
      publish: (d) => {
        seen.push(JSON.stringify(d.author))
        d.author = { reference_to: 'author', value: d.author[0].uid }
        if (n++ === 0) { return Promise.reject(new Error('blip')) }

        return Promise.resolve()
      },
    }
    const h = await boot({ pages: { init: { items: [item], sync_token: 'S1' } }, config: { syncManager: { itemRetryDelay: 1 } }, store })
    await h.start()
    await waitFor(() => h.token() && h.token().token === 'S1')
    expect(seen).toEqual(['[{"uid":"t1"}]', '[{"uid":"t1"}]'])
    expect(fs.existsSync(path.join(h.dir, 'unprocessible', 'failed.json'))).toBe(false)
  })
})

describe('N-2: a failed token write with a broken logger', () => {
  test('does not stop the queue', async () => {
    const { Q } = require('../src/core/q')
    const { logger } = require('../src/util/logger')
    const self: any = { tokenFrozen: false, persistToken: () => Promise.reject(new Error('disk full')), done: jest.fn() }
    const original = logger.error
    logger.error = () => { throw new Error('logger bug') }
    try {
      await Q.prototype.handleMarker.call(self, { _checkpoint: { name: 'sync_token', token: 'S1' } })
    } finally {
      logger.error = original
    }
    expect(self.done).toHaveBeenCalledTimes(1)
  })
})

describe('A2-1: a bad itemRetries value falls back to the default', () => {
  test.each([[NaN], [Infinity], [-1], ['3']])('%p gives 3 store calls, a record and a token', async (itemRetries: any) => {
    let calls = 0
    const h = await boot({ pages: { init: { items: [entry('blog', 'e1')], sync_token: 'S1' } },
      config: { syncManager: { itemRetries, itemRetryDelay: 1 } },
      store: { publish: () => { calls++; return calls > 20 ? new Promise(() => undefined) : Promise.reject(new Error('db down')) } } })
    await h.start()
    await waitFor(() => h.token() && h.token().token === 'S1')
    expect(calls).toBe(3)
    expect(fs.existsSync(path.join(h.dir, 'unprocessible', 'failed.json'))).toBe(true)
  })
})

describe('N15: a throwing error listener does not defeat halt', () => {
  test('the token is frozen and the item is recorded', async () => {
    const pages = { init: { items: [entry('blog', 'e1')], sync_token: 'S1' } }
    const h = await boot({ pages, config: { syncManager: { onItemFailure: 'halt', itemRetries: 0 } },
      store: { publish: () => Promise.reject(new Error('db down')) } })
    h.sm.notifications.on('error', () => { throw new Error('listener bug') })
    await h.start()
    await waitFor(() => fs.existsSync(path.join(h.dir, 'unprocessible', 'failed.json')))
    await settle()
    expect(h.token()).toBeUndefined()
  })
})

describe('W2: failed items file problems', () => {
  const pages = { init: { items: [entry('blog', 'e1')], sync_token: 'S1' } }
  const failing = { publish: () => Promise.reject(new Error('db down')) }
  const cfg = { syncManager: { itemRetries: 0 } }
  const failedFile = (h) => path.join(h.dir, 'unprocessible', 'failed.json')

  test.each([['not json'], ['{"a":1}']])('an unusable failed.json (%s) is renamed and a new one is started, the token moves', async (content) => {
    const h = await boot({ pages, config: cfg, store: failing })
    fs.mkdirSync(path.join(h.dir, 'unprocessible'))
    fs.writeFileSync(failedFile(h), content)
    await h.start()
    await waitFor(() => h.token() && h.token().token === 'S1')
    const names = fs.readdirSync(path.join(h.dir, 'unprocessible'))
    expect(names.filter((n) => n.indexOf('failed-corrupt-') === 0).length).toBe(1)
    expect(JSON.parse(fs.readFileSync(failedFile(h), 'utf8'))[0].data.uid).toBe('e1')
  })

  test('a failed items path that cannot be created holds the token back', async () => {
    const h = await boot({ pages, config: cfg, store: failing })
    fs.writeFileSync(path.join(h.dir, 'unprocessible'), 'a file, not a folder')
    await h.start()
    await waitFor(() => h.calls.publish.length === 1)
    await settle(150)
    expect(h.token()).toBeUndefined()
  })
})

describe('N4: a logger without warn does not switch the retry off', () => {
  test('the store write is retried', async () => {
    let n = 0
    const h = await boot({ pages: { init: { items: [entry('blog', 'e1')], sync_token: 'S1' } }, config: { syncManager: { itemRetryDelay: 1 } },
      store: { publish: () => n++ === 0 ? Promise.reject(new Error('blip')) : Promise.resolve() } })
    h.logSpy[2].mockImplementation(() => { throw new TypeError('warn is not a function') })
    await h.start()
    await waitFor(() => h.token() && h.token().token === 'S1')
    expect(h.calls.publish.length).toBe(2)
  })
})
