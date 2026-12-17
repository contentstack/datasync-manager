/* Test harness for the core audit tests. No port, no network. Token files go under os.tmpdir(). */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const at = '2026-01-01T00:00:00.000Z'

export const entry = (ct, uid, locale = 'en-us') => ({
  content_type_uid: ct,
  data: { uid, title: uid, publish_details: { locale } },
  event_at: at,
  type: 'entry_published',
})
export const entryDeleted = (ct, uid, locale = 'en-us') => ({
  content_type_uid: ct,
  data: { uid, locale },
  event_at: at,
  type: 'entry_deleted',
})
export const asset = (uid, locale = 'en-us') => ({
  content_type_uid: 'sys_assets',
  data: {
    publish_details: { locale },
    title: uid,
    uid,
    url: 'https://images.contentstack.io/v3/assets/a1/' + uid + '/v1/' + uid + '.jpg',
  },
  event_at: at,
  type: 'asset_published',
})

export const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })

  return { promise, resolve, reject }
}

export const waitFor = async (cond, ms = 3000) => {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (cond()) { return true }
    await new Promise((r) => setTimeout(r, 10))
  }

  return !!cond()
}

/**
 * pages: map from request key to a response. Key is 'init', the pagination_token or the sync_token value.
 * A value that is a function is called with the request and may return a promise.
 */
export const boot = async (opts: any = {}) => {
  jest.resetModules()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-core-'))
  process.env.TOKEN_PATH = dir
  delete process.env.SYNC_ENV
  const requests: any[] = []
  const order: string[] = []
  const get = jest.fn((req) => {
    requests.push(JSON.parse(JSON.stringify(req)))
    order.push('get')
    if (req.path && req.path.indexOf('content_types') !== -1) {
      const uid = req.path.split('/').pop()
      if (opts.schema) { return opts.schema(uid, req) }

      return Promise.resolve({ content_type: { uid, title: uid, schema: [] } })
    }
    const key = req.qs.init ? 'init' : (req.qs.pagination_token || req.qs.sync_token)
    const page = opts.pages[key]
    if (typeof page === 'function') { return page(req) }
    if (!page) { return Promise.reject(new Error('no fake page for ' + key)) }

    return Promise.resolve(JSON.parse(JSON.stringify(page)))
  })
  jest.doMock('../../src/api', () => ({ get, init: jest.fn() }))
  jest.doMock('../../src/core/inet', () => ({
    init: jest.fn(),
    netConnectivityIssues: (e) => !!e && (e.code === 'ECONNRESET' || e.code === 'ETIMEDOUT'),
  }))
  const calls: any = { publish: [], unpublish: [], delete: [], updateContentType: [] }
  const mk = (name) => jest.fn((data) => {
    calls[name].push(data)
    if (opts.store && opts.store[name]) { return opts.store[name](data) }

    return Promise.resolve()
  })
  const store: any = {
    delete: mk('delete'),
    getConfig: () => ({}),
    publish: mk('publish'),
    setAssetStore: () => undefined,
    setConfig: () => undefined,
    start: () => Promise.resolve(store),
    unpublish: mk('unpublish'),
    updateContentType: mk('updateContentType'),
  }
  const assetStore: any = {
    delete: () => Promise.resolve(),
    download: () => Promise.resolve(),
    getAssetLocation: () => Promise.resolve(''),
    getConfig: () => ({}),
    setConfig: () => undefined,
    start: () => Promise.resolve(assetStore),
    unpublish: () => Promise.resolve(),
  }
  let notify
  const listener: any = {
    getConfig: () => ({}),
    register: (fn) => { notify = fn },
    setConfig: () => undefined,
    start: () => { order.push('listener.start'); return Promise.resolve() },
  }
  const sm = require('../../src')
  sm.setAssetStore(assetStore)
  sm.setContentStore(store)
  sm.setListener(listener)
  const cfg = {
    contentstack: { apiKey: 'API_KEY', deliveryToken: 'DELIVERY_TOKEN', environment: opts.environment },
    plugins: [],
    ...(opts.config || {}),
  }
  const logSpy = [jest.spyOn(console, 'log'), jest.spyOn(console, 'info'), jest.spyOn(console, 'warn'),
    jest.spyOn(console, 'error')]
  logSpy.forEach((s) => s.mockImplementation(() => undefined))
  const start = () => sm.start(cfg)

  return {
    calls, dir, get, listener, logSpy, notify: () => notify, order, requests, sm, start, store,
    token: () => {
      const f = path.join(dir, '.token')

      return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : undefined
    },
    checkpoint: () => {
      const f = path.join(dir, '.checkpoint')

      return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : undefined
    },
  }
}
