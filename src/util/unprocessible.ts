/*!
* Contentstack DataSync Manager
* This module saves filtered/failed items
* Copyright (c) 2019 Contentstack LLC
* MIT Licensed
*/

import { getConfig } from '../index'
import { renameSync } from 'fs'
import { existsSync, readFile, writeFile } from './fs'
import { getFile } from './index'
import { logger } from './logger'
import { MESSAGES } from './messages'

const counter = {
  failed: 0,
  filtered: 0,
}

const serializeError = (error) => {
  if (error instanceof Error) {
    const out: any = { message: error.message, name: error.name, stack: error.stack }
    const extra: any = error
    if (extra.code !== undefined) { out.code = extra.code }
    if (extra.status !== undefined) { out.status = extra.status }

    return out
  }
  try {
    JSON.stringify(error)

    return error
  } catch (e) {
    return String(error)
  }
}

// All saves go through one chain. Each save reads the file, adds a record and writes it back, so two saves
// at the same time would lose records.
let saveChain: Promise<any> = Promise.resolve()

const writeFailedRecord = async (obj) => {
  const config = getConfig()
  const data = (obj && obj.data && typeof obj.data === 'object') ? { ...obj.data } : (obj && obj.data)
  if (data && data._content_type) {
    delete data._content_type
  }
  const record = {
    checkpoint: obj && obj.checkpoint,
    data,
    error: serializeError(obj && obj.error),
    timestamp: new Date().toISOString(),
  }
  let filename
  if (counter.failed === 0) {
    filename = `${config.paths.failed}.json`
  } else {
    filename = `${config.paths.failed}-${counter.failed}.json`
  }
  const file: string = await (getFile(filename, () => {
    counter.failed++

    return `${config.paths.failed}-${counter.failed}.json`
  }) as any)
  let records = []
  if (existsSync(file)) {
    let parsed
    try {
      parsed = JSON.parse((await readFile(file)) as any)
    } catch (parseError) {
      parsed = undefined
    }
    if (Array.isArray(parsed)) {
      records = parsed
    } else {
      // Not usable (cut, or not a list). Keep it for a look and start a new file, so that one bad file does
      // not hold the saved token back at every failed item.
      const aside = `${file.replace(/\.json$/, '')}-corrupt-${Date.now()}.json`
      renameSync(file, aside)
      logger.error(`The failed items file ${file} could not be read. It was renamed to ${aside}.`)
    }
  }
  records.push(record)
  await writeFile(file, JSON.stringify(records))
}

/**
 * @description Saves an item that the engine failed to process, when 'syncManager.saveFailedItems' is true.
 * The record has the item (without the content type schema), the error (message and stack), the token that
 * was held back and a timestamp. Saves run one after the other. The promise resolves with 'obj' when the
 * record is on disk (or when the option is off) and rejects when it could not be written.
 * @param {Object} obj - Contains 'error', 'data' and optionally 'checkpoint'
 * @returns {Promise} Resolves with 'obj'
 */
export const saveFailedItems = (obj) => {
  const config = getConfig()
  if (!config.syncManager || !config.syncManager.saveFailedItems || !config.paths) {
    return Promise.resolve(obj)
  }
  const result = saveChain.then(() => writeFailedRecord(obj)).then(() => obj)
  // the chain goes on after a failed save
  saveChain = result.catch(() => undefined)

  return result
}

interface IFailedItems {
  items: any[]
  name: string
  token: string
  timestamp: string
}

/**
 * @description Saves items filtered from SYNC API response
 * @param {Object} items - Filtered items
 * @param {String} name - Page name where items were filtered
 * @param {String} token - Page token value
 * @returns {Promise} Returns a promise
 */
export const saveFilteredItems = (items, name, token) => {
  return new Promise(async (resolve, reject) => {
    try {
      const config = getConfig()
      let filename
      if (!config.syncManager.saveFilteredItems) {
        return resolve('')
      }
      const objDetails = {
        items,
        name,
        timestamp: new Date().toISOString(),
        token,
      }

      if (counter.filtered === 0) {
        filename = `${config.paths.filtered}.json`
      } else {
        filename = `${config.paths.filtered}-${counter.filtered}.json`
      }
      const file: string = await (getFile(filename, () => {
        counter.filtered++

        return `${config.paths.filtered}-${counter.filtered}.json`
      }) as any)

      if (existsSync(file)) {
        return readFile(file).then((data) => {
          const loggedItems: IFailedItems[] = JSON.parse((data as any))
          loggedItems.push(objDetails)

          return writeFile(file, JSON.stringify(loggedItems)).then(resolve).catch((error) => {
            // failed to log failed items
            logger.error(MESSAGES.UNPROCESSIBLE.WRITE_FAILED(loggedItems, file, error))
            logger.error(error)

            return resolve('')
          })
        }).catch((error) => {
          logger.error(MESSAGES.UNPROCESSIBLE.READ_FAILED(file))
          logger.error(error)

          return resolve('')
        })
      }

      return writeFile(file, JSON.stringify([objDetails])).then(resolve).catch((error) => {
        logger.error(MESSAGES.UNPROCESSIBLE.WRITE_OBJECT_FAILED(file, objDetails, error))
        logger.error(error)

        return resolve('')
      })
    } catch (error) {
      return reject(error)
    }
  })
}
