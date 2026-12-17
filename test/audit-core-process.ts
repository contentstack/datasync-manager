/* Audit tests for M9 and M21: graceful stop. process.exit and process.abort are spies. */
import { boot, deferred, entry, waitFor } from './dummy/audit-core-harness'
// marked 17 is ESM only and jest cannot load it here. The tests do not render markdown.
jest.mock('marked', () => ({ __esModule: true, default: { marked: (s) => s } }))

let exit
let abort
const before: any = {}
const events = ['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection']

beforeEach(() => {
  events.forEach((e) => { before[e] = process.listeners(e as any).slice() })
  exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as any)
  abort = jest.spyOn(process, 'abort').mockImplementation((() => undefined) as any)
})
afterEach(() => {
  events.forEach((e) => process.listeners(e as any).forEach((l) => {
    if (before[e].indexOf(l) === -1) { process.removeListener(e as any, l as any) }
  }))
  jest.restoreAllMocks()
  delete process.env.TOKEN_PATH
})

// Drive the handlers through the listeners that configure() registers on the process.
const registered = (event) => process.listeners(event as any).filter((l) => before[event].indexOf(l) === -1)
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

test('SIGTERM: the current item and the queued items are stored, exit code 0, no abort', async () => {
  const gate = deferred()
  const pages = { init: { items: [entry('blog', 'e1'), entry('blog', 'e2')], sync_token: 'S1' } }
  const h = await boot({ pages, config: { syncManager: { processTimeout: 300 } },
    store: { publish: (d) => d.uid === 'e1' ? gate.promise : Promise.resolve() } })
  await h.start()
  await waitFor(() => h.calls.publish.length === 1)
  const stopping = (registered('SIGTERM')[0] as any)('SIGTERM')
  setTimeout(() => gate.resolve(), 50)
  await Promise.race([stopping, wait(1000)])
  await wait(400)
  expect(abort).not.toHaveBeenCalled()
  expect(exit).toHaveBeenCalledWith(0)
  expect(h.calls.publish.map((d) => d.uid)).toEqual(['e1', 'e2'])
  // the page is stored completely, so the token moves
  expect(h.token()).toMatchObject({ name: 'sync_token', token: 'S1' })
})

test('SIGTERM: an item that never finishes does not block the exit for longer than processTimeout', async () => {
  const pages = { init: { items: [entry('blog', 'e1')], sync_token: 'S1' } }
  const h = await boot({ pages, config: { syncManager: { processTimeout: 100 } }, store: { publish: () => new Promise(() => undefined) } })
  await h.start()
  await waitFor(() => h.calls.publish.length === 1)
  await Promise.race([(registered('SIGTERM')[0] as any)('SIGTERM'), wait(1000)])
  await wait(300)
  expect(abort).not.toHaveBeenCalled()
  expect(exit).toHaveBeenCalledWith(0)
})

test('exitOnUncaughtError true: uncaught error is logged, the process exits with a code that is not 0, no abort', async () => {
  const h = await boot({ pages: { init: { items: [], sync_token: 'S1' } }, config: { syncManager: { processTimeout: 100, exitOnUncaughtError: true } } })
  await h.start()
  await Promise.race([(registered('uncaughtException')[0] as any)(new Error('boom')), wait(1000)])
  await wait(300)
  expect(exit).toHaveBeenCalledTimes(1)
  expect(exit.mock.calls[0][0]).not.toBe(0)
  expect(abort).not.toHaveBeenCalled()
  expect(h.logSpy[3]).toHaveBeenCalled()
})

test.each(['uncaughtException', 'unhandledRejection'])('default: %s is logged, the process stays up and the next poke syncs', async (event) => {
  const pages: any = { S1: { items: [], sync_token: 'S2' }, init: { items: [], sync_token: 'S1' } }
  const h = await boot({ pages, config: { syncManager: { processTimeout: 100, cooloff: 0 } } })
  await h.start()
  await (registered(event)[0] as any)(new Error('host problem'))
  await wait(300)
  expect(exit).not.toHaveBeenCalled()
  expect(h.logSpy[3]).toHaveBeenCalled()
  const before = h.get.mock.calls.length
  await require('../src/core/index').poke()
  expect(h.get.mock.calls.length).toBe(before + 1)
})

test('configure() registers the handlers once', async () => {
  await boot({ pages: {} })
  const p = require('../src/core/process')
  const n = process.listenerCount('SIGTERM')
  p.configure()
  p.configure()
  expect(process.listenerCount('SIGTERM')).toBe(n + 1)
})
