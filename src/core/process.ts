/*!
* Contentstack DataSync Manager
* Copyright (c) 2019 Contentstack LLC
* MIT Licensed
*/

/**
 * @note 'SIGKILL' cannot have a listener installed, it will unconditionally terminate Node.js on all platforms.
 * @note 'SIGSTOP' cannot have a listener installed.
 */

import { getConfig } from '../index'
import { logger } from '../util/logger'
import { MESSAGES } from '../util/messages'
import { recover, shutdown } from './index'

let configured = false
let stopping: Promise<void> | undefined

// The part of the stop time in which waiting items are still stored. The rest is for the item that is being
// stored when that part ends.
const DRAIN_SHARE = 0.8
// the longest wait a Node.js timer takes, a longer one fires at once
const MAX_TIMER = 2147483647

/**
 * @description Stops the engine: stores the items that wait in the queue and finishes the current one, for at
 * most 'duration' ms. Items that are left are dropped. Tokens are written only for stored work, so a restart
 * fetches them again.
 */
const stopEngine = async (duration: number) => {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      try {
        logger.warn(MESSAGES.PROCESS.STOP_TIMEOUT(duration))
      } catch (logError) {
        // a logger without warn() must not stop the exit
      }
      resolve('')
    }, duration)
  })
  try {
    await Promise.race([
      shutdown(duration * DRAIN_SHARE).catch((error) => {
        logger.error(error)
      }),
      timeout,
    ])
  } finally {
    clearTimeout(timer)
  }
}

const stopTimeout = (): number => {
  const { syncManager } = getConfig()

  return Math.min((process.env.KILLDURATION) ? calculateKillDuration() : syncManager.processTimeout, MAX_TIMER)
}

/**
 * @description Handles process exit. Stores the waiting items, stops the engine and exits with code 0.
 * It waits at most 'syncManager.processTimeout' ms (or KILLDURATION), then exits anyway.
 * @param {String} signal - Process signal
 */
export const handleExit = (signal) => {
  if (!stopping) {
    const killDuration = stopTimeout()
    logger.info(MESSAGES.PROCESS.SHUTDOWN(signal, killDuration))
    stopping = stopEngine(killDuration).then(() => {
      process.exit(0)
    })
  }

  return stopping
}

/**
 * https://www.joyent.com/node-js/production/design/errors
 * https://stackoverflow.com/questions/7310521/node-js-best-practice-exception-handling/23368579
 *
 * @description Manage unhandled errors. The handlers are process wide, so they also see errors of the host
 * application. 'syncManager.exitOnUncaughtError' (default false):
 * - false: the error is logged and the process stays up. The engine is not locked (master locked it and
 *   unlocked it after 10 s, which could leave the engine shut). If the sync gate is held while no sync is
 *   running, it is released, so the next notification can sync.
 * - true: the engine stops in the same way as for a signal and the process exits with code 1. Run it under a process
 *   manager that starts it again.
 * @param {Object} error - Unhandled error object
 */
export const unhandledErrors = (error) => {
  logger.error(MESSAGES.PROCESS.UNHANDLED_ERROR)
  logger.error(error)
  const { syncManager } = getConfig()
  if (!(syncManager && syncManager.exitOnUncaughtError === true)) {
    recover()

    return Promise.resolve()
  }
  if (!stopping) {
    logger.error(MESSAGES.PROCESS.UNHANDLED_EXIT)
    stopping = stopEngine(stopTimeout()).then(() => {
      process.exit(1)
    })
  }

  return stopping
}

/**
 * @description Validates 'process.env.KILLDURATION' time passed
 */
const calculateKillDuration = () => {
  const killDuration = parseInt(process.env.KILLDURATION, 10)
  if (isNaN(killDuration)) {
    const { syncManager } = getConfig()

    return syncManager.processTimeout
  }

  return killDuration
}

export const configure = () => {
  if (configured) {
    return
  }
  configured = true
  process.on('SIGTERM', handleExit)
  process.on('SIGINT', handleExit)
  process.on('uncaughtException', unhandledErrors)
  process.on('unhandledRejection', unhandledErrors)
}
