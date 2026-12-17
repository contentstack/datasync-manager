/*!
 * Contentstack DataSync Manager
 * Copyright (c) 2019 Contentstack LLC
 * MIT Licensed
 */

import Debug from 'debug'
import {
  cloneDeep,
  find,
  isEmpty,
  map,
  merge,
  remove,
} from 'lodash'
import marked from 'marked'
import {
  dirname,
  isAbsolute,
  join,
  resolve,
} from 'path'
import {
  getConfig,
} from '../index'
import {
  existsSync,
  mkdirpSync,
  stat,
} from './fs'
import {
  logger,
} from './logger'
import {
  MESSAGES,
} from './messages'
import {
  saveFilteredItems,
} from './unprocessible'
import {
  validateItemStructure,
} from './validations'

import { config as defaultConfig } from '../config'
import { sanitizePath } from './../plugins/helper';

const debug = Debug('util:index')

// Re-export messages for convenience
export { MESSAGES } from './messages'
const formattedAssetType = '_assets'
const formattedContentType = '_content_types'
const assetType = 'sys_assets'

/**
 * @description Utility that filters items based on 'locale'.
 * @param {Object} response - SYNC API's response
 * @param {Object} config - Application config
 * @returns {Promise} Returns a promise
 */
export const filterItems = async (response, config) => {
  const locales = map(config.locales, 'code')
  // backwardCompatibility true (default): 'locales' lists the locales to remove.
  // false: 'locales' is an allowlist, an empty list means all locales.
  const compat = !(config.syncManager && config.syncManager.backwardCompatibility === false)
  const isFiltered = (locale) => {
    if (compat) {
      return locales.indexOf(locale) !== -1
    }

    return locales.length !== 0 && locales.indexOf(locale) === -1
  }
  const filteredObjects = remove(response.items, (item) => {
    // validate item structure. If the structure is not as expected, filter it out
    if (!(validateItemStructure(item))) {

      return item
    }
    // To handle content-type.
    if (!(item as any).data) {
      return false;
    }
    // for published items
    if ((item as any).data.publish_details) {
      return isFiltered((item as any).data.publish_details.locale)
      // for unpublished items || deleted items
    } else if ((item as any).data.locale) {
      return isFiltered((item as any).data.locale)
    }

    return false
  })

  if (filteredObjects.length === 0) {
    return
  }

  // do something with filteredObjects
  let name
  if (response.pagination_token) {
    name = 'pagination_token'
  } else {
    name = 'sync_token'
  }

  await saveFilteredItems(filteredObjects, name, response[name])

  return
}

export const formatSyncFilters = (config) => {
  if (config.syncManager.filters && typeof config.syncManager.filters === 'object') {
    const filters = config.syncManager.filters
    for (const filter in filters) {
      if (filters[filter] && filters[filter] instanceof Array && filters[filter].length) {
        const filtersData = filters[filter]
        filtersData.forEach((element, index) => {
          if (typeof element !== 'string' || element.length === 0) {
            filtersData.splice(index, 1)
          }
        })

        // if length = 0, remove it from filters
        if (filtersData.length === 0) {
          delete config.syncManager.filters[filter]
        }
      }
    }
  }

  return config
}

/**
 * @description Groups items based on their content type
 * @param {Array} items - An array of SYNC API's item
 * @returns {Object} Returns an 'object' who's keys are content type uids
 */
export const groupItems = (items) => {
  const bucket = {}
  items.forEach((item) => {
    if (item._content_type_uid === assetType) {
      item._content_type_uid = formattedAssetType
    }
    if (bucket.hasOwnProperty(item._content_type_uid)) {
      bucket[item._content_type_uid].push(item)
    } else {
      bucket[item._content_type_uid] = [item]
    }
  })

  return bucket
}

/**
 * @description Formats SYNC API's items into defined standard
 * @param {Array} items - SYNC API's items
 * @param {Object} config - Application config
 */
export const formatItems = (items, config, syncedAt?: string) => {
  const time = syncedAt || new Date().toISOString()
  for (let i = 0, j = items.length; i < j; i++) {
    switch (items[i].type) {
      case 'asset_published':
        delete items[i].type
        items[i]._content_type_uid = formattedAssetType
        items[i]._type = config.contentstack.actions.publish
        // extra keys
        items[i]._synced_at = time
        const assetLocale = items[i].data.publish_details.locale
        items[i] = merge(cloneDeep(items[i]), items[i].data)
        items[i].locale = assetLocale
        break
      case 'asset_unpublished':
        delete items[i].type
        items[i]._content_type_uid = formattedAssetType
        items[i]._type = config.contentstack.actions.unpublish
        items[i] = merge(items[i], items[i].data)
        break
      case 'asset_deleted':
        delete items[i].type
        items[i]._content_type_uid = formattedAssetType
        items[i]._type = config.contentstack.actions.delete
        items[i] = merge(items[i], items[i].data)
        break
      case 'entry_published':
        delete items[i].type
        items[i]._type = config.contentstack.actions.publish
        items[i]._content_type_uid = items[i].content_type_uid
        // extra keys
        items[i]._synced_at = time
        const entryLocale = items[i].data.publish_details.locale
        items[i] = merge(cloneDeep(items[i]), items[i].data)
        items[i].locale = entryLocale
        break
      case 'entry_unpublished':
        delete items[i].type
        items[i]._content_type_uid = items[i].content_type_uid
        items[i]._type = config.contentstack.actions.unpublish
        items[i] = merge(items[i], items[i].data)
        break
      case 'entry_deleted':
        delete items[i].type
        items[i]._content_type_uid = items[i].content_type_uid
        items[i]._type = config.contentstack.actions.delete
        items[i] = merge(items[i], items[i].data)
        break
      case 'content_type_deleted':
        delete items[i].type
        items[i]._type = config.contentstack.actions.delete
        items[i].uid = items[i].content_type_uid
        items[i]._content_type_uid = formattedContentType
        break
      default:
        logger.error(MESSAGES.UTIL.ITEM_TYPE_MISMATCH)
        logger.error(MESSAGES.UTIL.ITEM_SERIALIZED(items[i]))
        // remove the element from items[i]s
        items[i].splice(i, 1)
        i--
        break
      }
  }

  return items
}

/**
 * Not called by the engine any more: it queues a checkpoint marker item after every page instead (see
 * 'postProcess' in core/index.ts). Kept, and fixed, for programs that use it.
 * @description Add's checkpoint data on the last item found on the 'SYNC API items' collection
 * @param {Object} groupedItems - Grouped items { groupItems(items) - see above } referred by their content type
 * @param {Object} syncResponse - SYNC API's response
 */
export const markCheckpoint = (groupedItems, syncResponse) => {
  const tokenName = (syncResponse.pagination_token) ? 'pagination_token' : 'sync_token'
  const tokenValue = syncResponse[tokenName]
  const contentTypeUids = Object.keys(groupedItems)
  if (contentTypeUids.length === 0) {
    return groupedItems
  }
  // The engine queues assets first, then content types, then entries. The marker goes on the group that is
  // queued last, so that the marked item is not reached before the others.
  const others = contentTypeUids.filter((uid) => uid !== '_assets' && uid !== '_content_types')
  let target
  if (others.length) {
    target = others[others.length - 1]
    debug(MESSAGES.UTIL.MIXED_CT(target))
  } else if (contentTypeUids.indexOf('_content_types') !== -1) {
    target = '_content_types'
    debug(MESSAGES.UTIL.ONLY_CT_EVENTS(target))
  } else {
    target = '_assets'
    debug(MESSAGES.UTIL.ONLY_ASSETS(target))
  }
  const items = groupedItems[target]
  // find the last item, add checkpoint to it
  items[items.length - 1]._checkpoint = {
    name: tokenName,
    token: tokenValue,
  }

  return groupedItems
}

/**
 * @description Calcuates filename for ledger and unprocessible files
 * @param {String} file - File to be calculated on
 * @param {Function} rotate - File rotation logic (should return a string)
 * @returns {String} Returns path to a file
 */
export const getFile = (file, rotate) => {
  // tslint:disable-next-line: no-shadowed-variable
  return new Promise((resolve, reject) => {
    const config = getConfig()
    if (existsSync(file)) {
      return stat(file, (statError, stats) => {
        if (statError) {
          return reject(statError)
        } else if (stats.isFile()) {
          if (stats.size > config.syncManager.maxsize) {
            file = rotate()
          }

          return resolve(file)
        } else {
          return reject(new Error(MESSAGES.UTIL.FILE_NOT_TYPE(file)))
        }
      })
    } else {
      // the folder of the file itself (the failed and filtered files may not live in 'unprocessibleDir')
      mkdirpSync(dirname(file))

      return resolve(file)
    }
  })
}

const findAssets = (parentEntry, key, schema, entry, bucket, isFindNotReplace) => {
  try {
    const { contentstack } = getConfig()
    const isMarkdown = (schema.field_metadata.markdown) ? true : false
    let matches
    let convertedText
    if (isMarkdown) {
      convertedText = marked.marked(entry)
    } else {
      convertedText = entry
    }

    // tslint:disable-next-line: max-line-length
    const regexp = new RegExp(contentstack.regexp.rte_asset_pattern_1.url, contentstack.regexp.rte_asset_pattern_1.options)
    // tslint:disable-next-line: no-conditional-assignment
    while ((matches = regexp.exec(convertedText)) !== null) {
      if (matches && matches.length) {
        const assetObject: any = {}
        assetObject.url = matches[0]
        assetObject.uid = matches[3]
        assetObject.download_id = matches[4]

        if (isFindNotReplace) {
          // no point in adding an object, that has no 'url'
          // even if the 'asset' is found, we do not know its version
          bucket.push(assetObject)
        } else {
          const asset: any = find(bucket, (item) => {
            // tslint:disable-next-line: max-line-length
            const newRegexp = new RegExp(contentstack.regexp.rte_asset_pattern_2.url, contentstack.regexp.rte_asset_pattern_2.options)
            let urlparts
            // tslint:disable-next-line: no-conditional-assignment
            while ((urlparts = newRegexp.exec(item.url)) !== null) {

              return assetObject.download_id === urlparts[4]
            }

            return undefined
          })
          if (typeof asset !== 'undefined') {
            if (isMarkdown) {
              parentEntry[key] = parentEntry[key].replace(assetObject.url, `${encodeURI(asset._internal_url)}\\n`)
            } else {
              parentEntry[key] = parentEntry[key].replace(assetObject.url, encodeURI(asset._internal_url))
            }
          }
        }
      }
    }
  } catch (error) {
    logger.error(error)
  }
}

const iterate = (schema, entry, bucket, findNoteReplace, parentKeys) => {
  try {
    for (let index = 0; index < parentKeys.length; index++) {
      const parentKey = parentKeys[index]
      const subEntry = entry[parentKey]

      if (subEntry && !(isEmpty(subEntry)) && index === (parentKeys.length - 1)) {
        if (subEntry instanceof Array && subEntry.length) {
          subEntry.forEach((subEntryItem, idx) => {
            // tricky!
            if (!(isEmpty(subEntryItem))) {
              findAssets(subEntry, idx, schema, subEntryItem, bucket, findNoteReplace)
            }
            // iterate(schema, subEntryItem, bucket, findNoteReplace, parentKeys)
          })

          return
        } else if (entry !== undefined) {
          findAssets(entry, parentKey, schema, subEntry, bucket, findNoteReplace)

          return
        }
      } else if (subEntry !== undefined) {
        const subKeys = cloneDeep(parentKeys).splice(index)

        if (subEntry && subEntry instanceof Array && subEntry.length) {
          subEntry.forEach((subEntryItem) => {
            iterate(schema, subEntryItem, bucket, findNoteReplace, cloneDeep(subKeys))
          })

          return
        } else {
          iterate(schema, subEntry, bucket, findNoteReplace, subKeys)

          return
        }
      }
    }
  } catch (error) {
    logger.error(error)
  }
}

export const getOrSetRTEMarkdownAssets = (schema, entry, bucket = [], isFindNotReplace, parent = []) => {
  for (let i = 0, j = schema.length; i < j; i++) {
    if (schema[i].data_type === 'text' && schema[i].field_metadata && (schema[i].field_metadata.allow_rich_text ||
        schema[i].field_metadata.markdown)) {
      parent.push(schema[i].uid)
      iterate(schema[i], entry, bucket, isFindNotReplace, parent)
      parent.pop()
    } else if ((schema[i].data_type === 'group' || schema[i].data_type === 'global_field') && schema[i].schema) {
      parent.push(schema[i].uid)
      getOrSetRTEMarkdownAssets(schema[i].schema, entry, bucket, isFindNotReplace, parent)
      parent.pop()
    } else if (schema[i].data_type === 'blocks') {
      for (let k = 0, l = schema[i].blocks.length; k < l; k++) {
        parent.push(schema[i].uid)
        parent.push(schema[i].blocks[k].uid)
        getOrSetRTEMarkdownAssets(schema[i].blocks[k].schema, entry, bucket, isFindNotReplace, parent)
        parent.pop()
        parent.pop()
      }
    }
  }

  if (isFindNotReplace) {
    return bucket
  }

  return entry
}

export const normalizePluginPath = (config, plugin, isInternal) => {
  let pluginPath
  if (plugin.path && typeof plugin.path === 'string' && plugin.path.length > 0) {
    if (isAbsolute(plugin.path)) {
      if (!existsSync(plugin.path)) {
        throw new Error(MESSAGES.UTIL.PLUGIN_PATH_NOT_EXIST(plugin.path))
      }

      return plugin.path
    }

    pluginPath = resolve(join(sanitizePath(config.paths.baseDir), sanitizePath(plugin.name), 'index.js'))

    if (!existsSync(pluginPath)) {
      throw new Error(MESSAGES.UTIL.PLUGIN_PATH_NOT_EXIST(pluginPath))
    }

    return pluginPath
  }

  if (isInternal) {
    pluginPath = join(sanitizePath(__dirname), '..', 'plugins', sanitizePath(plugin.name.slice(13)), 'index.js')

    if (existsSync(pluginPath)) {
      return pluginPath
    }
  }

  pluginPath = resolve(join(sanitizePath(config.paths.plugin), sanitizePath(plugin.name), 'index.js'))
  if (!existsSync(pluginPath)) {
    throw new Error(MESSAGES.UTIL.UNABLE_TO_FIND_PLUGIN(plugin))
  }

  return pluginPath
}

export const filterUnwantedKeys = (action, data, unwanted?) => {
  if (action === 'publish') {
    const contentStore = unwanted ? { unwanted } : getConfig().contentStore
    switch (data._content_type_uid) {
      case '_assets':
        data = filterKeys(data, contentStore.unwanted.asset)
        break
      case '_content_types':
        data = filterKeys(data, contentStore.unwanted.contentType)
        break
      default:
        data = filterKeys(data, contentStore.unwanted.entry)
    }
  }

  return data
}

// TODO
// Add option to delete embedded documents
const filterKeys = (data, unwantedKeys) => {
  for (const key in unwantedKeys) {
    // We need _content_type for handling asset published/unpublished events in entry object (Wherever it is referenced).
    if (key === '_content_type') {
      continue;
    }
    if (unwantedKeys[key] && data.hasOwnProperty(key)) {
      delete data[key]
    }
  }

  return data
}

export const getSchema = (action, data) => {
  let schema
  if (action === 'publish' && data._content_type_uid !== '_assets') {
    schema = data._content_type
    schema._content_type_uid = '_content_types'
    schema.event_at = data.event_at
    schema._synced_at = data._synced_at
    schema.locale = data.locale
  }

  return { schema }
}

/**
 * @public
 * @description Stateless formatting of one Sync API item, the way the engine does it before it calls the store.
 * It reads no module state and does not change its input. Use it to format items fetched by another program.
 * @param {Object} item - One item of the Sync API's 'items' array
 * @param {Object} options - Optional. 'contentType': the content type schema (needed to build the schema of
 * an entry publish), 'syncedAt': ISO timestamp for '_synced_at', 'actions': names of the actions,
 * 'unwanted': keys removed before the store call, 'branch': branch name added to data and schema
 * @returns {Object} { action, data, schema }. 'data' is the input of store[action](), 'schema' is the input of
 * store.updateContentType() and is undefined for assets and for events other than publish.
 */
export const formatSyncItem = (item, options: any = {}) => {
  const actions = options.actions || defaultConfig.contentstack.actions
  const unwanted = options.unwanted || defaultConfig.contentStore.unwanted
  const formatted = formatItems([cloneDeep(item)], { contentstack: { actions } }, options.syncedAt)[0]
  const action = formatted._type
  if (options.contentType && action === actions.publish && formatted._content_type_uid !== formattedAssetType) {
    formatted._content_type = cloneDeep(options.contentType)
  }
  if (options.branch) {
    formatted.branch = options.branch
  }
  let schema
  if (action === actions.publish && formatted._content_type_uid !== formattedAssetType && formatted._content_type) {
    schema = getSchema(action, formatted).schema
  }
  const data = filterUnwantedKeys(action, formatted, unwanted)
  if (schema !== undefined) {
    schema = filterUnwantedKeys(action, schema, unwanted)
    if (options.branch) {
      schema.branch = options.branch
    }
  }

  return { action, data, schema }
}
