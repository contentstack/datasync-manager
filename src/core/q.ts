/*!
* Contentstack DataSync Manager
* Copyright (c) 2019 Contentstack LLC
* MIT Licensed
*/

import Debug from 'debug'
import { EventEmitter } from 'events'
import { cloneDeep } from 'lodash'
import { lock, unlock } from '.'
import { filterUnwantedKeys, getSchema } from '../util/index'
import { logger } from '../util/logger'
import { MESSAGES } from '../util/messages'
import { series } from '../util/series'
import { saveFailedItems } from '../util/unprocessible'
import { load } from './plugins'
import { saveCheckpoint, saveToken } from './token-management'
import { getConfig } from '../index';

const debug = Debug('q')
const notifications = new EventEmitter()

let instance = null

// longest wait between two attempts to store one item, in milliseconds
const MAX_ITEM_RETRY_WAIT = 60000

/**
 * @summary Manages sync utilitiy's item queue
 * @description
 *  Handles/processes 'sync' items one at a time, firing 'before' and 'after' hooks
 */
export class Q extends EventEmitter {
  private readonly syncManager: any
  private readonly pluginInstances: any
  private readonly contentStore: any
  private readonly q: any
  private iLock: boolean
  private inProgress: boolean
  // true after an item failed. From then on no token is written, so a restart replays from the last
  // token that was written while every earlier item was stored.
  private tokenFrozen: boolean
  // true while the queue is emptied for a process exit
  private draining: boolean
  // items that failed in a row while the queue was emptied
  private drainFailures: number
  private stopping: boolean
  private stopWaiters: any[]

  /**
   * 'Q's constructor
   * @param {Object} connector - Content connector instance
   * @param {Object} config - Application config
   * @returns {Object} Returns 'Q's instance
   */
  constructor(contentStore, assetStore, config) {
    if (!instance && contentStore && assetStore && config) {
      super()
      this.pluginInstances = load(config)
      this.contentStore = contentStore
      this.syncManager = config.syncManager
      this.iLock = false
      this.inProgress = false
      this.tokenFrozen = false
      this.draining = false
      this.drainFailures = 0
      this.stopping = false
      this.stopWaiters = []
      this.q = []
      this.on('next', this.next)
      this.on('error', this.errorHandler)
      this.on('push', this.push)
      this.on('unshift', this.unshift)
      instance = this
      debug(MESSAGES.QUEUE.CONSTRUCTOR)
    }

    return instance
  }

  public unshift(data) {
    this.q.unshift(data)
    if (this.q.length > this.syncManager.queue.pause_threshold) {
      this.iLock = true
      lock()
    }
    debug(MESSAGES.QUEUE.CONTENT_TYPE_RECEIVED(data._content_type_uid, data._type))
    this.emit('next')
  }

  /**
   * @description Enter item into 'Q's queue
   * @param {Object} data - Formatted item from 'sync api's response
   */
  public push(data) {
    this.q.push(data)
    if (this.q.length > this.syncManager.queue.pause_threshold) {
      this.iLock = true
      lock()
    }
    debug(MESSAGES.QUEUE.CONTENT_TYPE_RECEIVED(data._content_type_uid, data._type))
    this.emit('next')
  }

  /**
   * @description Handles errors in 'Q'
   * @param {Object} obj - Errorred item
   */
  public async errorHandler(obj) {
    // The item was not stored. 'halt': the token must not move past it. 'record' (default): the item is
    // written to the failed items file first, and only then may the token move. If that write fails too,
    // the token is held back as in 'halt'. This runs before anything that a host can break (listeners, logger).
    try {
      // While the process stops, the store is often stopping too. Two failures in a row look like that: the token
      // stays, so a restart fetches the items again (the first one only when no page ended between the two, else it
      // is in the failed items file). One bad item is recorded like at any other time.
      if (this.draining) {
        this.drainFailures++
      }
      if (this.syncManager.onItemFailure === 'halt' || this.drainFailures > 1) {
        this.freezeToken()
      }
      try {
        await saveFailedItems(obj)
      } catch (saveError) {
        this.freezeToken()
        try {
          logger.error(MESSAGES.QUEUE.FAILED_ITEM_NOT_SAVED(saveError && saveError.message))
        } catch (logError) {
          // a broken logger must not stop the queue
        }
      }
    } catch (error) {
      this.freezeToken()
    }
    try {
      notify('error', obj)
      logger.error(obj)
      debug(MESSAGES.QUEUE.ERROR_HANDLER_CALLED(obj))
    } catch (error) {
      // a listener or the logger of the host threw: the queue goes on
      try {
        logger.error(MESSAGES.QUEUE.ERROR_IN_HANDLER)
        logger.error(error)
      } catch (logError) {
        // nothing more to do
      }
    }
    this.done()
  }

  /**
   * @description The process is about to stop. Items are still stored, until stop() is called.
   */
  public drain() {
    this.draining = true
  }

  /**
   * @description true when no item waits and none is being stored
   */
  public isIdle(): boolean {
    return !this.inProgress && this.q.length === 0
  }

  /**
   * @description true when the token is held back. Storing more items does not help a restart then.
   */
  public isTokenFrozen(): boolean {
    return this.tokenFrozen
  }

  /**
   * @description Stops taking new items. Items that wait in the queue are dropped (they are not stored, so the
   * token stays where it is and a restart fetches them again). Resolves when the current item has finished.
   */
  public stop(): Promise<void> {
    this.stopping = true
    this.q.length = 0

    return new Promise((resolve) => {
      if (!this.inProgress) {
        return resolve()
      }
      this.stopWaiters.push(resolve)
    })
  }

  /**
   * @description The store phase of an item: the store write (an asset download happens inside it) and
   * 'updateContentType'. A failure is tried again 'syncManager.itemRetries' times, waiting
   * 'syncManager.itemRetryDelay' ms, doubled each time. Both calls are safe to repeat.
   */
  private async storeItem(action, data, schema) {
    // only a finite number of 0 or more counts, anything else is the default (NaN would never end the loop)
    const valid = (value, fallback) => Number.isFinite(value) && value >= 0 ? value : fallback
    const retries = valid(this.syncManager.itemRetries, 2)
    const delay = valid(this.syncManager.itemRetryDelay, 500)
    // A store may change the object it gets (the MongoDB store rewrites reference fields in place). So the
    // first attempt gets the item as it is, and every repeat gets a fresh deep copy of the item as it was
    // before the first call.
    const pristine = retries > 0 ? cloneDeep({ data, schema }) : undefined
    for (let attempt = 0; ; attempt++) {
      try {
        const copy = attempt === 0 ? { data, schema } : cloneDeep(pristine)
        await this.contentStore[action](copy.data)
        if (typeof copy.schema !== 'undefined') {
          await this.contentStore.updateContentType(copy.schema)
        }

        return
      } catch (error) {
        if (attempt >= retries || this.stopping) {
          throw error
        }
        try {
          logger.warn(MESSAGES.QUEUE.ITEM_RETRY(action, attempt + 1, retries, error && error.message))
        } catch (logError) {
          // a logger without warn() must not switch the retry off
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(delay * Math.pow(2, attempt), MAX_ITEM_RETRY_WAIT)))
      }
    }
  }

  private freezeToken() {
    if (!this.tokenFrozen) {
      this.tokenFrozen = true
      try {
        logger.error(MESSAGES.QUEUE.TOKEN_FROZEN)
      } catch (logError) {
        // a broken logger must not stop the failed item from being saved
      }
    }
  }

  private done(data?) {
    this.inProgress = false
    const waiters = this.stopWaiters.splice(0)
    waiters.forEach((resolve) => resolve())
    if (!this.stopping) {
      this.emit('next', data)
    }
  }

  /**
   * @description Handles the checkpoint marker the engine queues after the items of a page. The queue works one
   * item at a time in order, so when the marker is reached every item before it has been stored.
   */
  private async handleMarker(marker) {
    try {
      if (this.tokenFrozen) {
        debug(MESSAGES.QUEUE.TOKEN_HELD_BACK())
      } else {
        await this.persistToken(marker._checkpoint)
      }
    } catch (error) {
      // a token that is behind is safe, the next marker writes it again
      try {
        logger.error(MESSAGES.QUEUE.TOKEN_WRITE_FAILED)
        logger.error(error)
      } catch (logError) {
        // a broken logger must not stop the queue
      }
    }
    this.done()
  }

  private async persistToken(checkpoint) {
    // one write must not block the other (a ledger problem must not keep the checkpoint file behind)
    let failure
    try {
      await saveToken(checkpoint.name, checkpoint.token)
    } catch (error) {
      failure = error
    }
    try {
      await saveCheckpoint(checkpoint.name, checkpoint.token)
    } catch (error) {
      failure = failure || error
    }
    if (failure) {
      throw failure
    }
  }

  public peek() {

    return this.q
  }

  /**
   * @description Calls next item in the queue
   */
  private async next() {
    try {
      if (this.stopping) {
        return
      }
      if (this.iLock && this.q.length < this.syncManager.queue.resume_threshold) {
        unlock(true)
        this.iLock = false
      }
      debug(MESSAGES.QUEUE.NEXT_CALLED(this.inProgress, this.q.length))
      if (!this.inProgress && this.q.length) {
        this.inProgress = true
        const item = this.q.shift()
        if (item && item._type === 'checkpoint') {
          return this.handleMarker(item)
        }
        this.process(item)
      }
    } catch (error) {
      logger.error(error)
      this.done()
    }
  }

  /**
   * @description Passes and calls the appropriate methods and hooks for item execution
   * @param {Object} data - Current processing item
   */
  private process(data) {
    try {
      notify(data._type, data)
    } catch (error) {
      // a listener of the host threw. The item must still be stored: the token moves past it.
      try {
        logger.error(error)
      } catch (logError) {
        // nothing more to do
      }
    }
    this.exec(data, data._type)
  }

  /**
   * @description Execute and manager current processing item. Calling 'before' and 'after' hooks appropriately
   * @param {Object} data - Current processing item
   * @param {String} action - Action to be performed on the item (publish | unpublish | delete)
   * @param {String} beforeAction - Name of the hook to execute before the action is performed
   * @param {String} afterAction - Name of the hook to execute after the action has been performed
   * @returns {Promise} Returns promise
   */
  private async exec(data, action) {
    let checkpoint: any
    try {
      const type = data._type.toUpperCase()
      const contentType = data._content_type_uid
      const locale = data.locale
      const uid = data.uid
      const branch = getConfig().contentstack.branch
      if (branch) data.branch = branch

      if (data.hasOwnProperty('_checkpoint')) {
        checkpoint = data._checkpoint
        delete data._checkpoint
      }
      debug(MESSAGES.QUEUE.EXECUTING(data))
      const beforeSyncInternalPlugins = []
      // re-initializing everytime with const.. avoids memory leaks
      const beforeSyncPlugins = []
      // re-initializing everytime with const.. avoids memory leaks
      const afterSyncPlugins = []
      let transformedData
      let transformedSchema

      let { schema } = getSchema(action, data)
      data = filterUnwantedKeys(action, data)
      if (typeof schema !== 'undefined') {
        schema = filterUnwantedKeys(action, schema)
      }

      logger.log(
        `${type}: { content_type: '${contentType}', ${
            (locale) ? `locale: '${locale}',` : ''
          } uid: '${uid}'} is in progress`,
        )

      this.pluginInstances.internal.beforeSync.forEach((method) => {
        beforeSyncInternalPlugins.push(() => method(action, data, schema))
      })

      await series(beforeSyncInternalPlugins)
      if (this.syncManager.pluginTransformations) {
        transformedData = data
        transformedSchema = schema
      } else {
        transformedData = cloneDeep(data)
        transformedSchema = cloneDeep(schema)
      }

      if (this.syncManager.serializePlugins) {
        this.pluginInstances.external.beforeSync.forEach((method) => {
          beforeSyncPlugins.push(() => method(action, transformedData, transformedSchema))
        })

        await series(beforeSyncPlugins)
      } else {
        this.pluginInstances.external.beforeSync.forEach((method) => {
          beforeSyncPlugins.push(method(action, transformedData, transformedSchema))
        })

        await Promise.all(beforeSyncPlugins)
      }
      debug(MESSAGES.QUEUE.BEFORE_PLUGINS)
      if (typeof schema !== 'undefined' && branch) {
        schema.branch = branch
      }
      await this.storeItem(action, data, schema)
      this.drainFailures = 0
      debug(MESSAGES.QUEUE.ACTION_COMPLETE(action))

      debug(MESSAGES.QUEUE.CONNECTOR_CALLED)
      if (this.syncManager.serializePlugins) {
        this.pluginInstances.external.afterSync.forEach((method) => {
          afterSyncPlugins.push(() => method(action, transformedData, transformedSchema))
        })

        await series(afterSyncPlugins)
      } else {
        this.pluginInstances.external.afterSync.forEach((method) => {
          afterSyncPlugins.push(method(action, transformedData, transformedSchema))
        })

        await Promise.all(afterSyncPlugins)
      }

      if (typeof checkpoint !== 'undefined' && !this.tokenFrozen) {
        // only items that carry their own marker (markCheckpoint). The engine uses marker items instead.
        await this.persistToken(checkpoint)
      }

      debug(MESSAGES.QUEUE.AFTER_PLUGINS)
      logger.log(
        `${type}: { content_type: '${contentType}', ${
            (locale) ? `locale: '${locale}',` : ''
          } uid: '${uid}'} was completed successfully!`,
        )
      this.done(data)
    } catch (error) {
      this.emit('error', {
        data,
        error,
        // tslint:disable-next-line: object-literal-sort-keys
        checkpoint,
      })
    }
  }
}

const notify = (event, obj) => {
  notifications.emit(event, obj)
}

export { notifications }
