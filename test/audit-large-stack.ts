/* Large stack tests: H1 (memory per page), H2 (stop drains the queue), H3 (a failed first sync is tried again).
   Fakes only, no network, no port. process.exit is a spy. */
import * as fs from 'fs'
import * as path from 'path'
import * as v8 from 'v8'
import * as vm from 'vm'
import { asset, boot, deferred, entry, waitFor } from './dummy/audit-core-harness'
// marked 17 is ESM only and jest cannot load it here. The tests do not render markdown.
jest.mock('marked', () => ({ __esModule: true, default: { marked: (s) => s } }))

const core = () => require('../src/core/index')
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const empty = (extra) => ({ items: [], ...extra })
const events = ['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection']
const before: any = {}
let exit

beforeEach(() => {
  events.forEach((e) => { before[e] = process.listeners(e as any).slice() })
  exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as any)
})
afterEach(() => {
  events.forEach((e) => process.listeners(e as any).forEach((l) => {
    if (before[e].indexOf(l) === -1) { process.removeListener(e as any, l as any) }
  }))
  jest.restoreAllMocks()
  delete process.env.TOKEN_PATH
})
const sigterm = () => (process.listeners('SIGTERM').filter((l) => before.SIGTERM.indexOf(l as any) === -1)[0] as any)('SIGTERM')
const published = (h) => h.calls.publish.map((d) => d.uid)
const tokenIs = (h, token) => h.token() && h.token().token === token

describe('H1: a page is released once its items are queued', () => {
  // pages P1..Pn, every response is watched with a WeakRef. The last page waits, so the sync is still running.
  const run = async (syncManager = {}, items = 2) => {
    v8.setFlagsFromString('--expose_gc')
    const gc = vm.runInNewContext('gc')
    const Ref = (global as any).WeakRef
    const refs: any[] = []
    const last = deferred()
    const pages: any = {}
    const count = 40
    const build = (n) => () => {
      if (n === count) { return last.promise.then(() => empty({ sync_token: 'S1' })) }
      const list = []
      for (let i = 0; i < items; i++) { list.push(entry('blog', `e${n}_${i}`)) }
      const response = { items: list, pagination_token: 'P' + (n + 1) }
      refs.push(new Ref(response))
      // the formatted items are new objects, so watch the raw data too
      refs.push(new Ref(list[0].data))

      return Promise.resolve(response)
    }
    for (let n = 1; n <= count; n++) { pages['P' + n] = build(n) }
    pages.init = build(0)
    const h = await boot({ pages, config: { syncManager } })
    const started = h.start()
    await waitFor(() => h.requests.some((r) => r.qs.pagination_token === 'P' + count))
    await waitFor(() => h.calls.publish.length === count * items)
    await wait(50)
    // the mocks keep every argument and result
    h.get.mockClear()
    h.store.publish.mockClear()
    h.store.updateContentType.mockClear()
    h.calls.publish.length = 0
    h.calls.updateContentType.length = 0
    await wait(20)
    gc()
    await wait(20)
    gc()
    const alive = refs.filter((r) => r.deref() !== undefined).length
    last.resolve()
    await started

    return { alive, total: refs.length }
  }

  test('fetched pages do not stay in memory until the sync ends', async () => {
    const { alive, total } = await run()
    expect(total).toBe(80)
    expect(alive).toBeLessThanOrEqual(4)
  })

  test('the same when the queue pauses and resumes fetching', async () => {
    const { alive } = await run({ queue: { pause_threshold: 4, resume_threshold: 2 } }, 5)
    expect(alive).toBeLessThanOrEqual(4)
  })
})

describe('H2: a stop stores the fetched items within processTimeout', () => {
  const slow = (ms) => ({ publish: () => wait(ms) })
  const items = (n, from = 0) => Array.from({ length: n }, (_x, i) => entry('blog', 'e' + (from + i)))

  test('the queue is stored and the token moves to the newest fetched one', async () => {
    const h = await boot({ pages: { init: { items: items(6), sync_token: 'S1' } }, config: { syncManager: { processTimeout: 2000 } }, store: slow(10) })
    await h.start()
    await waitFor(() => h.calls.publish.length === 1)
    await sigterm()
    expect(exit).toHaveBeenCalledWith(0)
    expect(published(h)).toEqual(['e0', 'e1', 'e2', 'e3', 'e4', 'e5'])
    expect(h.token()).toMatchObject({ name: 'sync_token', token: 'S1' })
  })

  test('a page that is being fetched is finished too: its request may have used up the saved token', async () => {
    const gate = deferred()
    const pages: any = { P1: () => gate.promise.then(() => ({ items: items(2, 2), pagination_token: 'P2' })), P2: empty({ sync_token: 'S1' }),
      init: { items: items(2), pagination_token: 'P1' } }
    const h = await boot({ pages, config: { syncManager: { processTimeout: 2000 } } })
    h.start()
    await waitFor(() => tokenIs(h, 'P1'))
    const stopping = sigterm()
    setTimeout(() => gate.resolve(), 50)
    await stopping
    expect(published(h)).toEqual(['e0', 'e1', 'e2', 'e3'])
    expect(tokenIs(h, 'P2')).toBe(true)
    // no new page is requested during the stop
    expect(h.requests.some((r) => r.qs.pagination_token === 'P2')).toBe(false)
  })

  test('a queue that is too long: the rest is dropped, the token stays, the exit is in time', async () => {
    const h = await boot({ pages: { init: { items: items(200), sync_token: 'S1' } }, config: { syncManager: { processTimeout: 300 } }, store: slow(10) })
    await h.start()
    await waitFor(() => h.calls.publish.length === 1)
    const t = Date.now()
    await sigterm()
    expect(Date.now() - t).toBeLessThan(400)
    expect(h.calls.publish.length).toBeGreaterThan(2)
    expect(h.calls.publish.length).toBeLessThan(60)
    // the last item that was started has finished: nothing is stored after the exit
    const stored = h.calls.publish.length
    await wait(50)
    expect(h.calls.publish.length).toBe(stored)
    expect(h.token()).toBeUndefined()
  })

  test('bad items that are not neighbours are recorded during the stop and the token moves', async () => {
    const h = await boot({ pages: { init: { items: items(5), sync_token: 'S1' } },
      config: { syncManager: { processTimeout: 2000, itemRetries: 0 } },
      store: { publish: (d) => wait(10).then(() => { if (d.uid === 'e1' || d.uid === 'e3') { throw new Error('bad item') } }) } })
    await h.start()
    await waitFor(() => h.calls.publish.length === 1)
    await sigterm()
    expect(published(h)).toEqual(['e0', 'e1', 'e2', 'e3', 'e4'])
    expect(tokenIs(h, 'S1')).toBe(true)
    expect(fs.readFileSync(path.join(h.dir, 'unprocessible', 'failed.json'), 'utf8')).toContain('bad item')
  })

  test('a very long processTimeout does not overflow the timer', async () => {
    const h = await boot({ pages: { init: { items: items(5), sync_token: 'S1' } }, config: { syncManager: { processTimeout: 1e10 } }, store: slow(10) })
    await h.start()
    await sigterm()
    expect(tokenIs(h, 'S1')).toBe(true)
  })

  test('a notification while the queue is stored, and an unlock by the queue, start no request', async () => {
    const h = await boot({ pages: { init: { items: items(8), pagination_token: 'P1' }, P1: empty({ sync_token: 'S1' }), S1: empty({ sync_token: 'S2' }) },
      config: { syncManager: { cooloff: 0, processTimeout: 2000, queue: { pause_threshold: 6, resume_threshold: 3 } } }, store: slow(10) })
    h.start()
    await waitFor(() => h.calls.publish.length === 1)
    await sigterm()
    expect(published(h).length).toBe(8)
    expect(tokenIs(h, 'P1')).toBe(true)
    expect(h.requests.filter((r) => !r.path).length).toBe(1)
  })

  test('the check after the cooloff, when it falls into the stop, starts no sync', async () => {
    const gate = deferred()
    const pages: any = { init: empty({ sync_token: 'S1' }), S1: () => gate.promise.then(() => ({ items: items(30), sync_token: 'S2' })), S2: empty({ sync_token: 'S3' }) }
    const h = await boot({ pages, config: { syncManager: { cooloff: 100, processTimeout: 2000 } }, store: slow(10) })
    await h.start()
    const first = core().poke()
    await core().poke()
    gate.resolve()
    await first
    await sigterm()
    expect(published(h).length).toBe(30)
    expect(tokenIs(h, 'S2')).toBe(true)
    expect(h.requests.filter((r) => !r.path).length).toBe(2)
  })

  test('a listener that throws does not lose the item', async () => {
    const h = await boot({ pages: { init: { items: items(2), sync_token: 'S1' } } })
    h.sm.notifications.on('publish', () => { throw new Error('host bug') })
    await h.start()
    await waitFor(() => tokenIs(h, 'S1'))
    expect(published(h)).toEqual(['e0', 'e1'])
  })

  test('the store is down during the stop: the token does not move past the failed items', async () => {
    const h = await boot({ pages: { init: { items: items(5), sync_token: 'S1' } },
      config: { syncManager: { processTimeout: 1000, itemRetries: 1, itemRetryDelay: 5 } },
      store: { publish: (d) => wait(10).then(() => { throw new Error('db down ' + d.uid) }) } })
    await h.start()
    await waitFor(() => h.calls.publish.length === 1)
    const t = Date.now()
    await sigterm()
    expect(Date.now() - t).toBeLessThan(500)
    expect(h.token()).toBeUndefined()
    expect(published(h)).not.toContain('e4')
  })

  test('nothing to do: the exit is immediate, and a notification during the stop starts no sync', async () => {
    const h = await boot({ pages: { init: empty({ sync_token: 'S1' }), S1: empty({ sync_token: 'S2' }) }, config: { syncManager: { cooloff: 0 } } })
    await h.start()
    await waitFor(() => tokenIs(h, 'S1'))
    const t = Date.now()
    const stopping = sigterm()
    await core().poke()
    await stopping
    core().unlock(true)
    await wait(30)
    expect(Date.now() - t).toBeLessThan(500)
    expect(h.requests.length).toBe(1)
  })
})

describe('H3: a first sync that fails on a lasting outage is tried again', () => {
  const outage = () => Object.assign(new Error('Max retry limit exceeded!'), { kind: 'sync', name: 'ApiRetryError', reason: 'attempts', status: 503 })

  test('it continues from the last fetched page and then starts the listener', async () => {
    let fail = 2
    const pages: any = { P1: () => fail-- > 0 ? Promise.reject(outage()) : Promise.resolve({ items: [entry('blog', 'e2')], sync_token: 'S1' }),
      init: { items: [entry('blog', 'e1')], pagination_token: 'P1' } }
    const h = await boot({ pages, config: { syncManager: { initialSyncRetryDelay: 20 } } })
    const emitted = jest.fn()
    h.sm.notifications.on('sync-error', emitted)
    await h.start()
    await waitFor(() => tokenIs(h, 'S1'))
    expect(published(h)).toEqual(['e1', 'e2'])
    expect(h.requests.filter((r) => r.qs.init).length).toBe(1)
    expect(h.requests.filter((r) => r.qs.pagination_token === 'P1').length).toBe(3)
    expect(emitted).toHaveBeenCalledTimes(2)
    expect(h.order[h.order.length - 1]).toBe('listener.start')
  })

  test('the first request fails: the filters are sent again', async () => {
    let fail = 1
    const pages: any = { init: () => fail-- > 0 ? Promise.reject(outage()) : Promise.resolve(empty({ sync_token: 'S1' })) }
    const h = await boot({ pages, config: { syncManager: { initialSyncRetryDelay: 5, filters: { content_type_uid: ['blog'] } } } })
    await h.start()
    expect(h.requests.map((r) => r.qs.content_type_uid)).toEqual(['blog', 'blog'])
  })

  test('a notification during the wait starts no second sync, it runs after the first sync', async () => {
    let fail = 1
    const pages: any = { S1: empty({ sync_token: 'S2' }), init: () => fail-- > 0 ? Promise.reject(outage()) : Promise.resolve(empty({ sync_token: 'S1' })) }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0, initialSyncRetryDelay: 80, startListenerBeforeSync: true } } })
    const started = h.start()
    await waitFor(() => h.requests.length === 1)
    await wait(10)
    core().recover()
    await h.notify()()
    expect(h.requests.length).toBe(1)
    await started
    await waitFor(() => h.requests.length === 3)
    expect(h.requests[2].qs.sync_token).toBe('S1')
  })

  test('a network outage (the gave up error carries ECONNRESET) is tried again too', async () => {
    let fail = 1
    const error = Object.assign(outage(), { code: 'ECONNRESET', status: undefined })
    const h = await boot({ pages: { init: () => fail-- > 0 ? Promise.reject(error) : Promise.resolve(empty({ sync_token: 'S1' })) },
      config: { syncManager: { initialSyncRetryDelay: 5 } } })
    await h.start()
    expect(h.requests.length).toBe(2)
    expect(h.order[h.order.length - 1]).toBe('listener.start')
  })

  test('an outage of the content type call: the page is fetched again and a stop afterwards does not wait', async () => {
    let fail = 1
    const pages: any = { P1: { items: [asset('a1'), entry('blog', 'e1')], sync_token: 'S1' }, init: empty({ pagination_token: 'P1' }) }
    const h = await boot({ pages, config: { syncManager: { initialSyncRetryDelay: 5 } },
      schema: (uid) => fail-- > 0 ? Promise.reject(Object.assign(outage(), { kind: 'content_type' })) : Promise.resolve({ content_type: { uid } }) })
    await h.start()
    await waitFor(() => tokenIs(h, 'S1'))
    expect(h.requests.filter((r) => r.qs.pagination_token === 'P1').length).toBe(2)
    expect(published(h)).toEqual(['a1', 'a1', 'e1'])
    const t = Date.now()
    await sigterm()
    expect(Date.now() - t).toBeLessThan(500)
  })

  test('retryInitialSync false rejects start() and the next notification can sync', async () => {
    const error = outage()
    const pages: any = { init: () => Promise.reject(error) }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0, retryInitialSync: false } } })
    await expect(h.start()).rejects.toBe(error)
    pages.init = empty({ sync_token: 'S1' })
    await core().poke()
    expect(h.requests.length).toBe(2)
  })

  test('an answer that will not change (401) is not tried again', async () => {
    const error = Object.assign(new Error('no'), { kind: 'sync', name: 'ApiError', status: 401 })
    const h = await boot({ pages: { init: () => Promise.reject(error) }, config: { syncManager: { initialSyncRetryDelay: 5 } } })
    await expect(h.start()).rejects.toBe(error)
    await wait(40)
    expect(h.requests.length).toBe(1)
  })

  test('a stop during the wait does not reject start() while items are stored', async () => {
    const list = Array.from({ length: 15 }, (_x, i) => entry('blog', 'e' + i))
    const h = await boot({ pages: { P1: () => Promise.reject(outage()), init: { items: list, pagination_token: 'P1' } },
      config: { syncManager: { initialSyncRetryDelay: 40, processTimeout: 2000 } }, store: { publish: () => wait(10) } })
    const settled = jest.fn()
    h.start().then(settled, settled)
    await waitFor(() => h.requests.some((r) => r.qs.pagination_token === 'P1'))
    await sigterm()
    expect(published(h).length).toBe(15)
    expect(tokenIs(h, 'P1')).toBe(true)
    expect(settled).not.toHaveBeenCalled()
  })

  test('a sync-error listener can start a sync after a final failure', async () => {
    const pages: any = { init: () => Promise.reject(Object.assign(new Error('no'), { name: 'ApiError', status: 401 })) }
    const h = await boot({ pages, config: { syncManager: { cooloff: 0 } } })
    h.sm.notifications.once('sync-error', () => { pages.init = empty({ sync_token: 'S1' }); core().poke() })
    await expect(h.start()).rejects.toMatchObject({ status: 401 })
    await waitFor(() => tokenIs(h, 'S1'))
    expect(h.requests.length).toBe(2)
  })

  test('a stop during the wait ends the retries', async () => {
    const h = await boot({ pages: { init: () => Promise.reject(outage()) }, config: { syncManager: { initialSyncRetryDelay: 60 } } })
    h.start().catch(() => undefined)
    await waitFor(() => h.requests.length === 1)
    await wait(10)
    await sigterm()
    expect(exit).toHaveBeenCalledWith(0)
    await wait(120)
    expect(h.requests.length).toBe(1)
    expect(fs.existsSync(path.join(h.dir, '.token'))).toBe(false)
  })
})
