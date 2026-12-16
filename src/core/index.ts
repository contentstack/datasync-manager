/*!
 * Contentstack DataSync Manager
 * Copyright (c) 2019 Contentstack LLC
 * MIT Licensed
 */
import * as fs from 'fs'
import * as path from 'path'
import Debug from 'debug'
import { EventEmitter } from 'events'
import { cloneDeep, remove } from 'lodash'
import { getConfig } from '../'
import { get, init as initAPI } from '../api'
import { existsSync, readFileSync } from '../util/fs'
import { filterItems, formatItems, groupItems } from '../util/index'
import { logger } from '../util/logger'
import { MESSAGES } from '../util/messages'
import { map } from '../util/promise.map'
import { saveFailedItems } from '../util/unprocessible'
import { notifications, Q as Queue } from './q'
import { getToken } from './token-management'
import { sanitizePath } from '../plugins/helper'

interface IQueryString {
  init?: true,
  pagination_token?: string,
  sync_token?: string,
}

interface IApiRequest {
  qs: IQueryString,
  path?: string,
}

interface IItem {
  content_type_uid: string,
  data: any,
  event_at: string,
  locale?: string,
}

interface ISyncResponse {
  items: IItem[],
  pagination_token?: string,
  sync_token?: string,
  limit?: number,
}

interface IToken {
  name: string
  token: string
}
interface ICheckpoint {
  enabled: boolean,
  filePath: string,
  preserve:boolean
}

const debug = Debug('sync-core')
const emitter = new EventEmitter()
const formattedAssetType = '_assets'
const formattedContentType = '_content_types'
const flag: any = {
  // number of sync calls (check, fire) that are running. Used by recover().
  active: 0,
  // true once the process is stopping. Nothing starts a sync or fetches another page from then on.
  closing: false,
  // number of pages that are being fetched or queued
  openPages: 0,
  SQ: false,
  WQ: false,
  lockdown: false,
}
let config
let Contentstack
let Q
// The newest token this process has fetched. The files only hold tokens whose items are stored, so the
// live loop (poke) continues from here and not from the files.
let fetchedToken: IToken | undefined

const tokenNames = ['sync_token', 'pagination_token']
// how often shutdown() looks whether the queue is empty, in milliseconds
const DRAIN_CHECK = 10
// the longest wait a Node.js timer takes, a longer one fires at once
const MAX_TIMER = 2147483647

/**
 * @description Environment for the Sync API calls.
 * backwardCompatibility true (default): the first sync uses the config value, NODE_ENV, 'development'; later
 * syncs use SYNC_ENV, the config value, 'development'.
 * false: one rule for both: config value, SYNC_ENV, NODE_ENV, 'development'.
 */
const resolveEnvironment = (firstSync: boolean): string => {
  const compat = !(config.syncManager && config.syncManager.backwardCompatibility === false)
  if (!compat) {
    return Contentstack.environment || process.env.SYNC_ENV || process.env.NODE_ENV || 'development'
  }
  if (firstSync) {
    return Contentstack.environment || process.env.NODE_ENV || 'development'
  }

  return process.env.SYNC_ENV || Contentstack.environment || 'development'
}

/**
 * @description Tells listeners of 'notifications' that a sync request failed. Event name: 'sync-error'.
 */
const reportSyncError = (error) => {
  try {
    if (error && error.name === 'InvalidTokenParameterError') {
      // The server does not accept the saved token. The engine does not restart from a full sync by itself,
      // that is a decision for the operator (see the README). The second argument names the parameter.
      const tokenParameter = error.parameter
      logger.error(MESSAGES.SYNC_CORE.TOKEN_REJECTED(tokenParameter))
      notifications.emit('sync-error', error, { tokenParameter })

      return
    }
    notifications.emit('sync-error', error)
  } catch (emitError) {
    debug(MESSAGES.SYNC_CORE.CHECK_FAILED, emitError)
  }
}

/**
 * @description Core's primary. This is where it starts..
 * @param {Object} connector - Content connector instance
 * @param {Object} config - Application config
 */
export const init = (contentStore, assetStore) => {
  config = getConfig()
  Q = new Queue(contentStore, assetStore, config)
  initAPI(config.contentstack)
  debug(MESSAGES.SYNC_CORE.START)

  return new Promise((resolve, reject) => {
    try {
      Contentstack = config.contentstack

      return firstSync()
        .then(() => {
          // notifications that came in during the initial sync (listener started first)
          if (flag.WQ && !flag.lockdown) {
            emitter.emit('check')
          }

          return resolve('')
        })
        .catch((error) => {
          if (flag.closing) {
            // The process stops and the queue is being stored. A host that exits when start() rejects would cut
            // that short, so start() stays pending until the exit.
            debug(MESSAGES.SYNC_CORE.CHECK_FAILED, error)

            return
          }

          return reject(error)
        })
    } catch (error) {
      return reject(error)
    }
  })
}

/**
 * @description Runs the first sync of this process. When the API calls gave up on a lasting outage
 * (ApiRetryError), it waits and goes on from the newest page it has fetched, until it succeeds: the listener is
 * not running yet, so nothing else would wake the engine. Any other error is final.
 * 'syncManager.retryInitialSync: false' makes every error final.
 */
const firstSync = async () => {
  const { initialSyncRetryDelay, retryInitialSync } = config.syncManager
  const delay = Number.isFinite(initialSyncRetryDelay) && initialSyncRetryDelay >= 0
    ? Math.min(initialSyncRetryDelay, MAX_TIMER) : 60000
  let request = buildInitialRequest()
  // Hold the sync gate while waiting too: a notification must not start a second sync. It runs after this one.
  flag.active++
  try {
    for (;;) {
      try {
        return await fire(request, true)
      } catch (error) {
        const final = retryInitialSync === false || !error || error.name !== 'ApiRetryError'
        if (final) {
          // before the report: a 'sync-error' listener may call poke()
          flag.SQ = false
        }
        reportSyncError(error)
        if (final) {
          throw error
        }
        logger.error(MESSAGES.SYNC_CORE.FIRST_SYNC_RETRY(error.message, delay))
        await new Promise((resolve) => setTimeout(resolve, delay))
        if (flag.closing) {
          throw error
        }
        request = fetchedToken ? tokenRequest(fetchedToken, resolveEnvironment(true)) : buildInitialRequest()
      }
    }
  } finally {
    flag.active--
  }
}

const tokenRequest = (token: IToken, environment: string): any => {
  return {
    qs: {
      environment,
      limit: config.syncManager.limit,
      [token.name]: token.token,
    },
  }
}

/**
 * @description The first request of the engine: the saved checkpoint, a token from the config, the token file,
 * or a full sync ('init') with the configured filters. Also used when a later sync finds no token at all
 * (for example after a failed first request), so that it repeats the proper first request.
 */
const buildInitialRequest = () => {
  const checkPointConfig: ICheckpoint = config.checkpoint
  const paths = config.paths
  const environment = resolveEnvironment(true)
  debug(MESSAGES.SYNC_CORE.ENVIRONMENT(environment))
  const request: any = {
    qs: {
      environment,
      limit: config.syncManager.limit,
    },
  }
  const checkpoint = loadCheckpoint(checkPointConfig, paths)
  if (checkpoint) {
    // the token is sent as the kind it was saved as
    request.qs[checkpoint.name] = checkpoint.token
  } else if (typeof Contentstack.sync_token === 'string' && Contentstack.sync_token.length !== 0) {
    request.qs.sync_token = Contentstack.sync_token
  } else if (typeof Contentstack.pagination_token === 'string' && Contentstack.pagination_token.length !== 0) {
    request.qs.pagination_token = Contentstack.pagination_token
  } else if (existsSync(paths.token)) {
    const token = JSON.parse(readFileSync(paths.token))
    request.qs[token.name] = token.token
  } else {
    request.qs.init = true
    if (config.syncManager.filters && typeof config.syncManager.filters === 'object') {
      const filters = config.syncManager.filters
      // tslint:disable-next-line: forin
      for (const filter in filters) {
        request.qs[filter] = filters[filter].join(',')
      }
    }
  }

  return request
}

const loadCheckpoint = (checkPointConfig: ICheckpoint, paths: any): { name: string, token: string } | undefined => {
  if (!checkPointConfig?.enabled) return undefined;

  // Try reading checkpoint from primary path
  let checkpoint = readHiddenFile(paths.checkpoint);

  // Fallback to filePath in config if not found
  if (!checkpoint) {
    const fallbackPath = path.join(
      sanitizePath(__dirname),
      sanitizePath(checkPointConfig.filePath || ".checkpoint")
    );
    checkpoint = readHiddenFile(fallbackPath);
  }

  if (checkpoint && typeof checkpoint.token === 'string' && checkpoint.token.length !== 0) {
    debug(MESSAGES.SYNC_CORE.TOKEN_FOUND, checkpoint);
    // a file written before the kind was stored has no name: it was always sent as sync_token
    const name = tokenNames.indexOf(checkpoint.name) !== -1 ? checkpoint.name : 'sync_token'
    debug(MESSAGES.SYNC_CORE.TOKEN_USING, checkpoint.token);

    return { name, token: checkpoint.token }
  }

  return undefined
};


function readHiddenFile(filePath: string) {
  try {
    if (!fs.existsSync(filePath)) {
      logger.error(MESSAGES.SYNC_CORE.FILE_NOT_FOUND(filePath));
      return;
    }
    const data = fs.readFileSync(filePath, "utf8"); 
    return JSON.parse(data); 
  } catch (err) {
    logger.error(MESSAGES.SYNC_CORE.FILE_READ_ERROR(err));
    return undefined;
  }
}

export const push = (data) => {
  Q.emit('push', data)
}

export const unshift = (data) => {
  Q.emit('push', data)
}

export const pop = () => {
  Q.emit('pop')
}

/**
 * @description Notifies the sync manager utility to wake up and start syncing..
 */
export const poke = async () => {
  try {
    debug(MESSAGES.SYNC_CORE.POKE_INVOKED);
    logger.info(MESSAGES.SYNC_CORE.POKE_NOTIFICATION)
    if (!flag.lockdown) {
      flag.WQ = true
      return await check()
    }
    return null;
  } catch (error) {
    debug(MESSAGES.SYNC_CORE.POKE_ERROR, error);
    throw error;
  }
}

/**
 * @description Check's if the status of the app when a new incoming notification is fired
 * @description Starts processing if the 'SQ: false'
 */
const check = async () => {
  try {
    debug(MESSAGES.SYNC_CORE.CHECK_CALLED(flag.SQ, flag.WQ))
    if (!flag.SQ && flag.WQ && !flag.closing) {
      flag.WQ = false
      flag.SQ = true
      flag.active++
      try {
        await sync();
      } finally {
        flag.active--
      }
      debug(MESSAGES.SYNC_CORE.CHECK_COMPLETE(config.syncManager.cooloff))
      // The gate (flag.SQ) is released by fire() when the sync ends. It is not touched here: a notification that
      // started the next sync during the cooloff must keep its gate until that sync ends.
      setTimeout(() => {
        emitter.emit('check')
      }, config.syncManager.cooloff)
    }
  } catch (error) {
    // Whatever the error was, release the gate: the next notification must be able to start a sync.
    flag.SQ = false
    logger.error(error)
    debug(MESSAGES.SYNC_CORE.CHECK_ERROR, error);
    reportSyncError(error)
    if (flag.WQ && !flag.lockdown) {
      // a notification arrived while the failed sync was running. Try once more for it.
      emitter.emit('check')
    }
    throw error;
  }
}

/**
 * @description Gets saved token, builds request object and fires the sync process
 */
const sync = async () => {
  try {
    debug(MESSAGES.SYNC_CORE.SYNC_STARTED);
    const tokenObject = fetchedToken || await getToken();
    debug(MESSAGES.SYNC_CORE.SYNC_TOKEN_OBJECT, tokenObject);
    const token: IToken = (tokenObject as IToken)
    let request: any
    if (!token || typeof token.name !== 'string' || typeof token.token !== 'string' || token.token.length === 0) {
      // no token at all: the first request never succeeded. Repeat it, do not send a request without a token.
      request = buildInitialRequest()
    } else {
      request = tokenRequest(token, resolveEnvironment(false))
    }
    return await fire(request)
  } catch (error) {
    debug(MESSAGES.SYNC_CORE.SYNC_ERROR, error);
    throw error
  }
}

/**
 * @description Used to lockdown the 'sync' process in case of exceptions
 */
export const lock = () => {
  debug(MESSAGES.SYNC_CORE.SYNC_LOCKED)
  flag.lockdown = true
}

/**
 * @description Used to unlock the 'sync' process in case of errors/exceptions
 */
export const unlock = (refire?: boolean) => {
  debug(MESSAGES.SYNC_CORE.SYNC_UNLOCKED, refire)
  if (flag.closing) {
    // the queue is being emptied for a process exit, do not fetch more
    return
  }
  flag.lockdown = false
  // Callers do not wait for the result, so a failure must not escape as an unhandled rejection.
  // check() reports the failure itself.
  const swallow = (error) => {
    debug(MESSAGES.SYNC_CORE.CHECK_FAILED, error)
  }
  if (typeof refire === 'boolean' && refire) {
    flag.WQ = true
    if (flag.requestCache && Object.keys(flag.requestCache).length) {
      const cached = flag.requestCache
      // clear it first, a later unlock() must not replay a request that was already replayed
      flag.requestCache = undefined
      // the sync that waits in postProcess() goes on with the next page
      cached.resolve(cached.params)

      return
    }
  }
  check().catch(swallow)
}

/**
 * @description Stops the engine for a process exit. No new sync and no new page starts. For at most 'drainTime'
 * ms the page that is being fetched is finished and the queue is stored, so that the saved token is the newest
 * one: some servers delete a token once it is used, and then an older saved token forces a full sync. After that
 * time, or when two items fail in a row, the rest of the queue is dropped and the item that is being stored is finished.
 * Tokens are written only for stored work, so a restart fetches dropped items again.
 */
export const shutdown = async (drainTime = 0) => {
  flag.closing = true
  lock()
  if (!Q) {
    return
  }
  const end = Date.now() + drainTime
  Q.drain()
  while (Date.now() < end && !Q.isTokenFrozen() && (flag.openPages > 0 || !Q.isIdle())) {
    await new Promise((resolve) => setTimeout(resolve, DRAIN_CHECK))
  }
  await Q.stop()
}

/**
 * @description Fires a request to the Sync API and processes the response page by page.
 * The sync gate (flag.SQ) is released on every failure, here, in one place.
 * This is a loop on purpose. When each page was fetched inside the promise of the page before it, every page
 * stayed in memory until the whole sync had ended.
 * @param {Object} req - Contentstack sync API request object
 * @param {Boolean} keepGate - true: the caller releases the gate after a failure
 */
const fire = async (req: IApiRequest, keepGate = false) => {
  flag.SQ = true
  flag.active++
  try {
    let next: any = req
    while (next) {
      next = await fireRequest(next)
    }

    return ''
  } catch (error) {
    if (!keepGate) {
      flag.SQ = false
    }
    throw error
  } finally {
    flag.active--
  }
}

/**
 * @description Releases the sync gate if it is held while no sync call is running (a stuck state), so that the
 * next notification can start a sync. It does nothing while a sync is running, so it can never cause two syncs
 * at once. Used after an error that the engine did not see itself.
 */
export const recover = () => {
  if (flag.SQ && flag.active === 0) {
    debug(MESSAGES.SYNC_CORE.SYNC_UNLOCKED, 'recover')
    flag.SQ = false
  }
}

/**
 * @description The page is in the queue or has failed. Counts once per page: shutdown() waits for this number.
 */
const closePage = (page: { open: boolean }) => {
  if (page.open) {
    page.open = false
    flag.openPages--
  }
}

/**
 * @description Fetches one page and queues its items. Resolves with the request of the next page, or with ''
 * when this was the last one.
 */
const fireRequest = (req: IApiRequest) => {
  debug(MESSAGES.SYNC_CORE.FIRE_CALLED(req))
  // Set when this page fails. A schema answer that arrives later (the calls run two at a time) must not
  // queue its entries: the page is fetched again, and newer pages may already be stored.
  const page = { dead: false, open: true }
  flag.openPages++

  return new Promise((resolve, rejectPage) => {
    const reject = (error) => {
      page.dead = true
      closePage(page)

      return rejectPage(error)
    }

    return get(req).then((response: ISyncResponse) => {
      delete req.qs.init
      delete req.qs.pagination_token
      delete req.qs.sync_token
      delete req.path
      const syncResponse: ISyncResponse = response
      debug(MESSAGES.SYNC_CORE.FIRE_COMPLETE(syncResponse.items.length));
      if (syncResponse.items.length) {
        return filterItems(syncResponse, config).then(() => {
          if (syncResponse.items.length === 0) {
            return postProcess(req, syncResponse, page)
              .then(resolve)
              .catch(reject)
          }
          syncResponse.items = formatItems(syncResponse.items, config)
          const groupedItems = groupItems(syncResponse.items)
          // send assets data for processing
          if (groupedItems[formattedAssetType]) {
            groupedItems[formattedAssetType].forEach((asset) => {
              Q.push(asset)
            })
            delete groupedItems[formattedAssetType]
          }
          if (groupedItems[formattedContentType]) {
            groupedItems[formattedContentType].forEach((contentType) => {
              Q.push(contentType)
            })
            delete groupedItems[formattedContentType]
          }

          const contentTypeUids = Object.keys(groupedItems)
          remove(contentTypeUids, (contentTypeUid) => {
            const items = groupedItems[contentTypeUid]
            // Delete and unpublish events need no schema. Only a group that has no publish event at all
            // goes straight to the queue, so the order of the events of a group does not change.
            if (items.every((item) => !item.publish_details)) {
              items.forEach((item) => Q.push(item))

              return true
            }

            return false
          })

          return map(contentTypeUids, (uid) => {

            return new Promise((mapResolve, mapReject) => {
              debug(MESSAGES.SYNC_CORE.API_CALL_CT(uid))
              return get({
                path: `${Contentstack.apis.content_types}${uid}`,
                qs: {
                  include_global_field_schema: config.contentstack.query.include_global_field_schema,
                },
              }).then((contentTypeSchemaResponse) => {
                const schemaResponse: {
                  content_type: any,
                } = (contentTypeSchemaResponse as any)
                if (page.dead) {
                  return mapResolve('')
                }
                if (schemaResponse.content_type) {
                  const items = groupedItems[uid]
                  items.forEach((entry) => {
                    entry._content_type = cloneDeep(schemaResponse.content_type)
                    Q.push(entry)
                  })

                  return mapResolve('')
                }
                const err: any = new Error(`Content type ${uid} schema not found!`)
                // Illegal content type call
                err.code = 'ICTC'

                return mapReject(err)
              }).catch((error) => {
                debug(MESSAGES.SYNC_CORE.ERROR_MAP, error)
                // The content type is gone: the server answers 422 with error code 118 (a final answer, not a
                // retry or network failure). Publish events cannot be stored without a schema, so they are
                // skipped and recorded, one after the other. Delete and unpublish events need no schema and are
                // applied as usual. A page must not fail for ever because of a removed content type.
                if (error && error.name === 'ApiError' && error.kind === 'content_type' &&
                  error.status === 422 && error.errorCode === 118) {
                  if (page.dead) {
                    return mapResolve('')
                  }
                  const items = groupedItems[uid]
                  const skipped = items.filter((item) => item.publish_details)
                  items.filter((item) => !item.publish_details).forEach((item) => Q.push(item))
                  logger.error(MESSAGES.SYNC_CORE.SCHEMA_GONE_SKIPPED(uid, skipped.length, error.status))

                  return skipped.reduce((chain, item) => {
                    return chain.then(() => saveFailedItems({ data: item, error }))
                  }, Promise.resolve()).then(() => mapResolve(''), (saveError) => {
                    logger.error(MESSAGES.SYNC_CORE.SKIP_NOT_SAVED(config.paths && config.paths.failed, saveError && saveError.message))

                    return mapReject(saveError)
                  })
                }

                return mapReject(error)
              })
            })
          }, 2).then(() => {
            return postProcess(req, syncResponse, page)
              .then(resolve)
              .catch(reject)
          }).catch((error) => {
            // Errorred while fetching content type schema
            debug(MESSAGES.SYNC_CORE.ERROR_MAP_RESOLVE, error)
            return reject(error)
          })
        }).catch((processError) => {
          debug(MESSAGES.SYNC_CORE.ERROR_FILTER_ITEMS, processError)
          return reject(processError)
        })
      }

      return postProcess(req, syncResponse, page)
        .then(resolve)
        .catch(reject)
    }).catch((error) => {
      debug(MESSAGES.SYNC_CORE.ERROR_FIRE, error);

      return reject(error)
    })
  })
}

/**
 * @description Process data once 'sync' data has been fetched. Every item of the page is in the queue by now.
 * @param {Object} req - Sync API request object
 * @param {Object} resp - Sync API response object
 * @param {Object} page - State of this page in fireRequest()
 */
const postProcess = (req, resp, page) => {

  return new Promise((resolve, reject) => {
    let name
    if (resp.pagination_token) {
      name = 'pagination_token'
    } else {
      name = 'sync_token'
    }

    try {
      if (typeof resp[name] === 'string' && resp[name].length !== 0) {
        // The token is written when the queue reaches this marker, that is when every item of the page
        // is stored. A page with no items gets a marker too.
        Q.push({
          _checkpoint: { name, token: resp[name] },
          _content_type_uid: '_checkpoint',
          _type: 'checkpoint',
        })
        fetchedToken = { name, token: resp[name] }
      }
      // re-fire!
      req.qs[name] = resp[name]
    } catch (error) {
      return reject(error)
    }
    closePage(page)

    if (flag.lockdown) {
      logger.log(MESSAGES.SYNC_CORE.CHECKPOINT_LOCKDOWN)
      flag.requestCache = {
        params: req,
        reject,
        resolve,
      }

      return
    }
    if (name === 'sync_token') {
      flag.SQ = false

      return resolve('')
    }

    debug(MESSAGES.SYNC_CORE.REFIRE_CALLED(req))

    return resolve(req)
  })
}

// check() reports its failure itself. Without a catch here the rejection would be unhandled.
emitter.on('check', () => {
  check().catch((error) => {
    debug(MESSAGES.SYNC_CORE.CHECK_FAILED, error)
  })
})
