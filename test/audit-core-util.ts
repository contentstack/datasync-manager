/* Audit tests for util and plugins: M11 (markCheckpoint), M16, M23 and the exported item formatting. */
import * as os from 'os'
import * as path from 'path'
import * as fs from 'fs'
import { asset, boot, entry, entryDeleted } from './dummy/audit-core-harness'
// marked 17 is ESM only and jest cannot load it here. The tests do not render markdown.
jest.mock('marked', () => ({ __esModule: true, default: { marked: (s) => s } }))

afterEach(() => { jest.restoreAllMocks(); jest.resetModules(); delete process.env.TOKEN_PATH })

describe('M23: backwardCompatibility and locales', () => {
  const run = async (syncManager, locales) => {
    jest.resetModules()
    process.env.TOKEN_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'dsm-util-'))
    const sm = require('../src')
    const util = require('../src/util/index')
    const { buildConfigPaths } = require('../src/util/build-paths')
    const config: any = { locales, paths: buildConfigPaths(), syncManager: { saveFilteredItems: false, ...syncManager } }
    sm.setConfig(config)
    const response: any = {
      items: [entry('blog', 'e1', 'en-us'), entry('blog', 'e2', 'fr-fr'), entryDeleted('blog', 'e3', 'fr-fr'),
        { type: 'content_type_deleted', content_type_uid: 'x' }],
      sync_token: 'S',
    }
    await util.filterItems(response, config)

    return response.items.map((i) => i.data ? i.data.uid : i.content_type_uid)
  }

  test('default (flag missing) keeps the old meaning: listed locales are removed', async () => {
    expect(await run({}, [{ code: 'en-us' }])).toEqual(['e2', 'e3', 'x'])
  })
  test('true keeps the old meaning', async () => {
    expect(await run({ backwardCompatibility: true }, [{ code: 'en-us' }])).toEqual(['e2', 'e3', 'x'])
  })
  test('false makes locales an allowlist', async () => {
    expect(await run({ backwardCompatibility: false }, [{ code: 'en-us' }])).toEqual(['e1', 'x'])
  })
  test('false with an empty list means all locales', async () => {
    expect(await run({ backwardCompatibility: false }, [])).toEqual(['e1', 'e2', 'e3', 'x'])
  })
})

describe('backwardCompatibility survives the config merge', () => {
  test('default is true', async () => {
    const h = await boot({ pages: { init: { items: [], sync_token: 'S1' } } })
    await h.start()
    expect(h.sm.getConfig().syncManager.backwardCompatibility).toBe(true)
  })
  test('an explicit false is kept', async () => {
    const h = await boot({ pages: { init: { items: [], sync_token: 'S1' } }, config: { syncManager: { backwardCompatibility: false } } })
    await h.start()
    expect(h.sm.getConfig().syncManager.backwardCompatibility).toBe(false)
  })
})

describe('backwardCompatibility with setConfig then start()', () => {
  test('an explicit false from setConfig is kept, and the default is true', async () => {
    const h = await boot({ pages: { init: { items: [], sync_token: 'S1' } } })
    h.sm.setConfig({ syncManager: { backwardCompatibility: false } })
    await h.start()
    expect(h.sm.getConfig().syncManager.backwardCompatibility).toBe(false)
  })
})

describe('M11: markCheckpoint', () => {
  test('assets and entries: the marker is not put on an asset', () => {
    const { markCheckpoint } = require('../src/util/index')
    const grouped: any = { _assets: [{ uid: 'a1' }], blog: [{ uid: 'e1' }] }
    // entries first in key order, then assets
    const ordered: any = { blog: grouped.blog, _assets: grouped._assets }
    const out = markCheckpoint(ordered, { sync_token: 'S1' })
    expect(out.blog[0]._checkpoint).toEqual({ name: 'sync_token', token: 'S1' })
    expect(out._assets[0]._checkpoint).toBeUndefined()
  })
  test('assets and content types: the marker is on the content type', () => {
    const { markCheckpoint } = require('../src/util/index')
    const out = markCheckpoint({ _content_types: [{ uid: 'c1' }], _assets: [{ uid: 'a1' }] }, { sync_token: 'S1' })
    expect(out._content_types[0]._checkpoint).toBeDefined()
    expect(out._assets[0]._checkpoint).toBeUndefined()
  })
})

describe('M16: the rich text plugin helper loads its config', () => {
  test('buildAssetObject works when the package entry is loaded first', () => {
    jest.resetModules()
    const sm = require('../src')
    sm.setConfig({ contentstack: { regexp: { asset_pattern: {
      options: 'ig', url: 'https://(assets|images).contentstack.io/v3/assets/(.*?)/(.*?)/(.*?)/(.*)' } } } })
    const helper = require('../src/plugins/helper')
    const built = helper.buildAssetObject({ url: 'https://images.contentstack.io/v3/assets/a/b/c/file.jpg' }, 'en-us', 'e1', 'blog')
    expect(built).toMatchObject({ _content_type_uid: '_assets', filename: 'file.jpg', locale: 'en-us' })
  })
})

describe('exported item formatting', () => {
  const AT = '2026-01-01T00:00:00.000Z'
  const SYNCED = '2026-02-02T00:00:00.000Z'
  const options = { syncedAt: SYNCED }

  test('is exported from the package entry', () => {
    expect(typeof require('../src').formatSyncItem).toBe('function')
  })

  test('entry publish: pinned output, input is not changed', () => {
    const { formatSyncItem } = require('../src')
    const input: any = { ...entry('blog', 'e1'), data: { uid: 'e1', title: 'T', publish_details: { locale: 'en-us' } } }
    const copy = JSON.parse(JSON.stringify(input))
    const out = formatSyncItem(input, { ...options, contentType: { uid: 'blog', title: 'Blog', schema: [] } })
    expect(input).toEqual(copy)
    const ct = { _content_type_uid: '_content_types', _synced_at: SYNCED, event_at: AT, locale: 'en-us', schema: [], title: 'Blog', uid: 'blog' }
    expect(out).toEqual({
      action: 'publish',
      data: { _content_type: ct, _content_type_uid: 'blog', _synced_at: SYNCED, event_at: AT, locale: 'en-us', title: 'T', uid: 'e1' },
      schema: ct,
    })
  })

  test('asset publish: pinned output', () => {
    const { formatSyncItem } = require('../src')
    const out = formatSyncItem(asset('a1'), options)
    expect(out).toEqual({
      action: 'publish',
      data: {
        _content_type_uid: '_assets', _synced_at: SYNCED, event_at: AT, locale: 'en-us', title: 'a1', uid: 'a1',
        url: 'https://images.contentstack.io/v3/assets/a1/a1/v1/a1.jpg',
      },
      schema: undefined,
    })
  })

  test('entry delete: pinned output', () => {
    const { formatSyncItem } = require('../src')
    const out = formatSyncItem(entryDeleted('blog', 'e1'), options)
    expect(out).toEqual({
      action: 'delete',
      data: { _content_type_uid: 'blog', _type: 'delete', content_type_uid: 'blog', data: { locale: 'en-us', uid: 'e1' },
        event_at: AT, locale: 'en-us', uid: 'e1' },
      schema: undefined,
    })
  })
})

describe('typed errors are exported from the package entry', () => {
  test.each(['ApiError', 'ApiRetryError', 'InvalidTokenParameterError'])('%s', (name) => {
    jest.resetModules()
    jest.dontMock('../src/api')
    expect(typeof require('../src')[name]).toBe('function')
  })
})
