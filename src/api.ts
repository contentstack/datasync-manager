/*!
* Contentstack DataSync Manager
* Copyright (c) 2019 Contentstack LLC
* MIT Licensed
*/

import Debug from 'debug'
import { request } from 'https'
import { join } from 'path'
import { stringify } from 'querystring'
import zlib from 'zlib'
import { URL } from 'url'
import { sanitizeUrl } from '@braintree/sanitize-url';
import { readFileSync } from './util/fs'
import { logger } from './util/logger'
import { MESSAGES } from './util/messages'

/**
 * @description Validates and sanitizes path to prevent SSRF attacks
 * @param {string} path - The path to validate
 * @returns {string} - Validated and sanitized path
 */
// const validatePath = (path: string): string => {
//   if (!path || typeof path !== 'string') {
//     throw new Error('Invalid path: path must be a non-empty string')
//   }

//   // Remove any potential scheme (http://, https://, //, etc.) to prevent host override
//   let sanitized = path.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, '')
  
//   // Remove any // that could be used to override hostname
//   sanitized = sanitized.replace(/^\/\/+[^/]*/, '/')
  
//   // Ensure path starts with /
//   if (!sanitized.startsWith('/')) {
//     sanitized = '/' + sanitized
//   }
  
//   // Check for suspicious patterns that could indicate SSRF attempts
//   const suspiciousPatterns = [
//     /^\/\/+/,        // Multiple slashes
//     /@/,             // @ symbol (could be used for authentication)
//     /\\/,            // Backslashes
//     /^https?:/i,     // URL schemes
//     /^\/\/[^/]/,     // Protocol-relative URLs with host
//   ]
  
//   for (const pattern of suspiciousPatterns) {
//     if (pattern.test(sanitized)) {
//       throw new Error(`Invalid path: contains suspicious characters - ${sanitized}`)
//     }
//   }
  
//   // Final check: path must be a valid API path format
//   if (!sanitized.match(/^\/[a-zA-Z0-9\/_.-]*(\?[a-zA-Z0-9=&_.-]*)?$/)) {
//     throw new Error(`Invalid path format: ${sanitized}`)
//   }
  
//   return sanitized
// }

const debug = Debug('api')
// Retry policy. All values can be set in the contentstack config.
const DEFAULT_MAX_RETRY_LIMIT = 40 // maximum number of attempts per call
const DEFAULT_RETRY_DELAY_BASE = 200 // first wait, in milliseconds
const DEFAULT_RETRY_DELAY_MAX = 30 * 1000 // cap for one wait, in milliseconds
const DEFAULT_RETRY_BUDGET_MINUTES = 30 // total time one call may spend retrying
const DEFAULT_TIMEOUT = 30 * 1000 // idle socket timeout, in milliseconds
const DEFAULT_RETRY_AFTER_MAX = 5 * 60 * 1000 // longest Retry-After that is honoured, in milliseconds
const DEFAULT_MAX_RESPONSE_MB = 512 // largest response, before and after decoding
const MAX_BODY_IN_ERROR = 4096 // characters of the response text kept in an error
let RETRY_AFTER_MAX = DEFAULT_RETRY_AFTER_MAX
let MAX_RESPONSE_BYTES = DEFAULT_MAX_RESPONSE_MB * 1024 * 1024
let MAX_RETRY_LIMIT = DEFAULT_MAX_RETRY_LIMIT
let RETRY_DELAY_BASE = DEFAULT_RETRY_DELAY_BASE
let RETRY_DELAY_MAX = DEFAULT_RETRY_DELAY_MAX
let RETRY_BUDGET_MS = DEFAULT_RETRY_BUDGET_MINUTES * 60 * 1000
let TIMEOUT = DEFAULT_TIMEOUT
let Contentstack

// Statuses that are worth another attempt. 429 is retried too, but only the time budget ends it.
// 525 and 530 (edge TLS handshake and origin DNS problems) are usually short lived. 526 and 527 are not retried:
// they are configuration faults that a retry does not clear.
const RETRYABLE_STATUS = [408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 530]
const RETRYABLE_NETWORK_CODES = [
  'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'ENETUNREACH', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH',
]

/**
 * Timing and transport can be replaced in tests so that no test sleeps or opens a socket.
 */
const defaultHooks = {
  now: () => Date.now(),
  random: () => Math.random(),
  request: undefined as any,
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}
let hooks = { ...defaultHooks }

/**
 * @internal Test hooks. Not part of the public API.
 */
export const _setApiHooks = (overrides: Partial<typeof defaultHooks>) => {
  hooks = { ...hooks, ...overrides }
}

/**
 * @internal Test hooks. Not part of the public API.
 */
export const _resetApiHooks = () => {
  hooks = { ...defaultHooks }
}

const warn = (message: string) => {
  try {
    (logger || console).warn(message)
  } catch (e) {
    // a logger that throws must not break a request
  }
}

/**
 * @description An API call that came back with an error status, or with a body that cannot be used.
 * `status` is the HTTP status, `errorCode` the Contentstack error code if the body has one,
 * `kind` tells which call it was: 'sync', 'content_type' or 'other'.
 */
export class ApiError extends Error {
  public status?: number
  public errorCode?: number
  public errors?: any
  public kind: string
  public path: string
  public body?: string
  public code?: string
  public location?: string
  public lastError?: any

  constructor(message: string, details: {
    status?: number, errorCode?: number, errors?: any, kind: string, path: string, body?: string, code?: string,
    location?: string, lastError?: any,
  }) {
    super(message)
    this.name = 'ApiError'
    this.status = details.status
    this.errorCode = details.errorCode
    this.errors = details.errors
    this.kind = details.kind
    this.path = details.path
    this.body = details.body === undefined ? undefined : String(details.body).slice(0, MAX_BODY_IN_ERROR)
    this.code = details.code
    this.location = details.location
    this.lastError = details.lastError
  }
}

/**
 * @description The server answered 422 with error code 141: a parameter is not valid. For the sync call this is
 * a token it does not accept. `parameter` names the one it rejected ('sync_token' or 'pagination_token'),
 * `parameters` lists all that were named. The caller decides what to do. Nothing is retried or reset here.
 */
export class InvalidTokenParameterError extends ApiError {
  public parameter?: string
  public parameters: string[]

  constructor(message: string, details: any, parameters: string[]) {
    super(message, details)
    this.name = 'InvalidTokenParameterError'
    this.parameters = parameters
    this.parameter = parameters.filter((name) => name === 'sync_token' || name === 'pagination_token')[0] || parameters[0]
  }
}

/**
 * @description The retry policy gave up. `reason` is 'attempts' or 'budget'. `lastError` is what the last
 * attempt produced. For a network failure `code` is copied from it so that the connectivity check still works.
 */
export class ApiRetryError extends ApiError {
  public reason: string

  constructor(reason: string, lastError: any, details: { kind: string, path: string }) {
    super(reason === 'attempts' ? 'Max retry limit exceeded!'
      : 'Max retry time exceeded!', {
      ...details,
      code: lastError && !(lastError instanceof ApiError) ? lastError.code : undefined,
      status: lastError && lastError.status,
    })
    this.name = 'ApiRetryError'
    this.reason = reason
    this.lastError = lastError
  }
}

/**
 * A retry or timeout setting must be a finite number of at least `min`. An absent key uses the default.
 * Anything else uses the default and says so once.
 */
const validNumber = (key: string, min: number, fallback: number): number => {
  const raw = Contentstack[key]
  if (raw === undefined || raw === null || raw === '') {
    return fallback
  }
  const value = typeof raw === 'string' && raw.trim() === '' ? NaN : Number(raw)
  if (!Number.isFinite(value) || value < min) {
    warn(`datasync-manager: config "${key}" (${String(raw)}) must be a finite number of at least ${min}. Using the default ${fallback}.`)

    return fallback
  }

  return value
}

/**
 * @description Initialize sync utilities API requests
 * @param {Object} contentstack - Contentstack configuration details
*/
export const init = (contentstack) => {
  const packageInfo: any = JSON.parse(readFileSync(join(__dirname, '..', 'package.json')))
  Contentstack = contentstack
  Contentstack.headers = {
    'X-User-Agent': `datasync-manager/v${packageInfo.version}`,
    'access_token': Contentstack.deliveryToken,
    'api_key': Contentstack.apiKey,
    'Accept-Encoding': 'gzip',
  }

  if (Contentstack.branch) {
    Contentstack.headers['branch'] = Contentstack.branch
  }

  MAX_RETRY_LIMIT = Math.floor(validNumber('MAX_RETRY_LIMIT', 1, DEFAULT_MAX_RETRY_LIMIT))
  RETRY_DELAY_BASE = validNumber('RETRY_DELAY_BASE', 1, DEFAULT_RETRY_DELAY_BASE)
  RETRY_DELAY_MAX = Math.max(validNumber('RETRY_DELAY_MAX', 1, DEFAULT_RETRY_DELAY_MAX), RETRY_DELAY_BASE)
  RETRY_BUDGET_MS = validNumber('RETRY_BUDGET_MINUTES', 0.01, DEFAULT_RETRY_BUDGET_MINUTES) * 60 * 1000
  TIMEOUT = validNumber('TIMEOUT', 100, DEFAULT_TIMEOUT)
  RETRY_AFTER_MAX = validNumber('RETRY_AFTER_MAX', 1, DEFAULT_RETRY_AFTER_MAX)
  MAX_RESPONSE_BYTES = validNumber('MAX_RESPONSE_MB', 1, DEFAULT_MAX_RESPONSE_MB) * 1024 * 1024
}

/**
 * Exponential backoff with jitter: half of the step is fixed, the other half is random.
 * The step doubles on each attempt and never passes the cap.
 */
const backoff = (attempt: number): number => {
  const step = Math.min(RETRY_DELAY_MAX, RETRY_DELAY_BASE * Math.pow(2, attempt - 1))

  return Math.round(step / 2 + hooks.random() * (step / 2))
}

/**
 * Retry-After is a number of seconds or an HTTP date. Returns milliseconds, or undefined.
 */
const parseRetryAfter = (value: any): number | undefined => {
  if (value === undefined || value === null || value === '') {
    return undefined
  }
  const text = String(Array.isArray(value) ? value[0] : value).trim()
  if (/^\d+(\.\d+)?$/.test(text)) {
    return Math.round(parseFloat(text) * 1000)
  }
  // only an HTTP date: a weekday, a day, a month, a year and a time. Date.parse alone accepts too much.
  if (!/^[A-Za-z]{3,9},?\s+\d{1,2}[\s-][A-Za-z]{3}[\s-]\d{2,4}\s+\d{2}:\d{2}:\d{2}/.test(text) &&
    !/^[A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}/.test(text)) {
    return undefined
  }
  const when = Date.parse(text)
  if (isNaN(when)) {
    return undefined
  }

  return Math.max(0, when - hooks.now())
}

const decodeOne = (raw: Buffer, encoding: string): Buffer => {
  const limit: any = { maxOutputLength: MAX_RESPONSE_BYTES }
  switch (encoding) {
    case '':
    case 'identity':
      return raw
    case 'gzip':
    case 'x-gzip':
      return zlib.gunzipSync(raw, limit)
    case 'deflate':
      try {
        return zlib.inflateSync(raw, limit)
      } catch (e) {
        if (e && e.code === 'ERR_BUFFER_TOO_LARGE') {
          throw e
        }
        // some servers send raw deflate without the zlib header
        return zlib.inflateRawSync(raw, limit)
      }
    case 'br':
      return (zlib as any).brotliDecompressSync(raw, limit)
    default:
      throw new Error(`Unsupported content-encoding: ${encoding}`)
  }
}

/**
 * Undoes the content encodings, last one applied first. Several can be listed, separated by commas.
 */
const decodeBody = (raw: Buffer, encodingHeader: any): string => {
  const list = String(encodingHeader || 'identity').split(',').map((name) => name.trim().toLowerCase()).reverse()
  let data = raw
  for (const encoding of list) {
    data = decodeOne(data, encoding)
  }

  return data.toString('utf-8')
}

interface IRawResponse {
  status: number,
  headers: any,
  body: Buffer,
}

/**
 * One HTTP attempt. Settles exactly once. A timeout rejects with a network style error (code ETIMEDOUT)
 * and then destroys the request. The error that destroy raises is ignored, so nothing else is started.
 */
const once = (options, label: string): Promise<IRawResponse> => {
  return new Promise((resolve, reject) => {
    let settled = false
    const resolveOnce = (value) => {
      if (!settled) {
        settled = true
        resolve(value)
      }
    }
    const rejectOnce = (error) => {
      if (!settled) {
        settled = true
        reject(error)
      }
    }

    try {
      const chunks: Buffer[] = []
      let received = 0
      const httpRequest = (hooks.request || request)(options, (response) => {
        response
          .on('data', (chunk) => {
            if (settled) {
              return
            }
            const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            received += piece.length
            if (received > MAX_RESPONSE_BYTES) {
              rejectOnce(Object.assign(new Error('Response is larger than the allowed size'), { code: 'ETOOLARGE' }))
              httpRequest.destroy()

              return
            }
            chunks.push(piece)
          })
          .on('end', () => {
            try {
              resolveOnce({
                body: Buffer.concat(chunks),
                headers: response.headers || {},
                status: response.statusCode,
              })
            } catch (error) {
              rejectOnce(error)
            }
          })
          .on('error', (error) => rejectOnce(error))
          .on('close', () => {
            if (!settled) {
              rejectOnce(Object.assign(new Error('Response closed before it ended'), { code: 'ECONNRESET' }))
            }
          })
      })

      httpRequest.setTimeout(options.timeout, () => {
        debug(MESSAGES.API.REQUEST_TIMEOUT(label))
        rejectOnce(Object.assign(new Error('Request timeout'), { code: 'ETIMEDOUT' }))
        httpRequest.destroy()
      })

      httpRequest.on('error', (error: any) => {
        debug(MESSAGES.API.REQUEST_ERROR(label, error?.message, error?.code))
        rejectOnce(error)
      })

      httpRequest.end()
    } catch (error) {
      rejectOnce(error)
    }
  })
}

const isRetryableNetworkError = (error: any): boolean => {
  return RETRYABLE_NETWORK_CODES.includes(error?.code) ||
    !!error?.message?.includes('socket hang up') ||
    !!error?.message?.includes('ETIMEDOUT')
}

const kindOf = (path: string): string => {
  if (Contentstack.apis) {
    if (Contentstack.apis.sync && path.indexOf(Contentstack.apis.sync) === 0) {
      return 'sync'
    }
    if (Contentstack.apis.content_types && path.indexOf(Contentstack.apis.content_types) === 0) {
      return 'content_type'
    }
  }

  return 'other'
}

/**
 * Builds the error for a final (not retried) answer.
 */
const toError = (res: IRawResponse, text: string, kind: string, path: string): ApiError => {
  const base = { body: text, kind, path, status: res.status }
  if (res.status >= 300 && res.status <= 399) {
    const location = res.headers && res.headers.location

    return new ApiError(`Unexpected redirect (status ${res.status}) for ${kind} request`, {
      ...base, code: 'EREDIRECT', location: typeof location === 'string' ? location : undefined,
    })
  }
  let parsed: any
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    parsed = undefined
  }
  const isObject = parsed && typeof parsed === 'object'
  const errorCode = isObject && typeof parsed.error_code === 'number' ? parsed.error_code : undefined
  const errors = isObject ? parsed.errors : undefined
  const detail = isObject && parsed.error_message ? `: ${parsed.error_message}` : ''
  const details = { ...base, errorCode, errors }
  if (res.status === 422 && errorCode === 141) {
    const parameters = errors && typeof errors === 'object' ? Object.keys(errors) : []

    return new InvalidTokenParameterError(
      `Parameter not accepted by the server (error 141): ${parameters.join(', ') || 'unknown'}`, details, parameters)
  }

  return new ApiError(`Request failed with status ${res.status} for ${kind} request${detail}`, details)
}

/**
 * @description Make API requests to Contentstack
 * @param {Object} req - API request object
 * @param {Number} RETRY - attempt number to start from (1 for a new call)
 *
 * The path is built from the base path on every attempt. `req` is not changed, apart from `method`.
 */
export const get = async (req, RETRY = 1): Promise<any> => {
  req.method = Contentstack.verbs.get
  const given = String(req.path || Contentstack.apis.sync)
  const questionMark = given.indexOf('?')
  const basePath = questionMark === -1 ? given : given.slice(0, questionMark)
  const query = [questionMark === -1 ? '' : given.slice(questionMark + 1), req.qs ? stringify(req.qs) : '']
    .filter(Boolean).join('&')
  const fullPath = query ? `${basePath}?${query}` : basePath
  const kind = kindOf(basePath)

  // Use URL constructor to safely encode and extract only the pathname
  // This breaks the taint chain by parsing as a URL relative to a safe base
  let safePath: string
  try {
    const url = new URL(fullPath, `${Contentstack.protocol}//${Contentstack.host}`)
    safePath = sanitizeUrl(url.pathname + url.search)
  } catch (e) {
    // Fallback: direct sanitization if URL parsing fails
    safePath = sanitizeUrl(encodeURI(fullPath))
  }

  // nosemgrep: javascript.lang.security.audit.ssrf.node-ssrf-injection.node-ssrf-injection
  // SSRF Protection: path parsed through the URL API and sanitized, hostname from trusted config
  const options = {
    headers: Contentstack.headers,
    hostname: Contentstack.host,
    method: Contentstack.verbs.get,
    path: safePath,
    port: Contentstack.port,
    protocol: Contentstack.protocol,
    timeout: TIMEOUT, // Configurable timeout to prevent socket hang ups
  }

  const started = hooks.now()
  const errorInfo = { kind, path: basePath }
  let attempt = RETRY
  let last: any
  // 429 answers are not counted against the attempt limit: only the time budget ends a rate limit
  let rateLimited = 0

  const describe = (error: any): string => {
    if (error && error.status) {
      return `status ${error.status}`
    }

    return `error ${(error && (error.code || error.message)) || 'unknown'}`
  }
  const elapsed = (): string => `${Math.round((hooks.now() - started) / 1000)} s`

  while (true) {
    if (attempt - rateLimited > MAX_RETRY_LIMIT) {
      throw new ApiRetryError('attempts', last, errorInfo)
    }
    let wait: number | undefined
    debug(MESSAGES.API.REQUEST(options.method, basePath))
    try {
      const res = await once(options, basePath)
      debug(MESSAGES.API.STATUS(res.status))
      const retryableStatus = RETRYABLE_STATUS.indexOf(res.status) !== -1
      let text = ''
      let decodeError: any
      try {
        text = decodeBody(res.body, res.headers['content-encoding'])
      } catch (error) {
        decodeError = error
      }
      if (res.status >= 200 && res.status <= 299) {
        // a body that does not decode or parse on a 200 is a transient fault (truncated, or an edge page): retried
        if (decodeError) {
          if (decodeError.code === 'ERR_BUFFER_TOO_LARGE') {
            throw new ApiError('Response is larger than the allowed size', {
              ...errorInfo, code: 'ETOOLARGE', status: res.status,
            })
          }
          if (/Unsupported content-encoding/.test(decodeError.message)) {
            throw new ApiError(`Response body could not be decoded: ${decodeError.message}`, {
              ...errorInfo, code: 'EDECODE', status: res.status,
            })
          }
          last = new ApiError(`Response body could not be decoded: ${decodeError.message}`, {
            ...errorInfo, code: 'EDECODE', status: res.status,
          })
        } else {
          try {
            return JSON.parse(text)
          } catch (parseError) {
            last = new ApiError(`Response body is not valid JSON (status ${res.status})`, {
              ...errorInfo, body: text, code: 'EBADBODY', status: res.status,
            })
          }
        }
      } else if (!retryableStatus) {
        debug(MESSAGES.API.REQUEST_FAILED({ method: options.method, path: basePath }))
        // the status decides, whatever the body: a body that does not decode is just empty here
        throw toError(res, text, kind, basePath)
      } else {
        // retryable status: remember the error, honour Retry-After if present
        last = toError(res, text, kind, basePath)
        wait = parseRetryAfter(res.headers['retry-after'])
      }
    } catch (error) {
      if (error instanceof ApiError) {
        throw error
      }
      if (!isRetryableNetworkError(error)) {
        // not a network error that a retry can clear: typed, with the original attached
        throw new ApiError(`Request failed: ${(error && error.message) || String(error)}`, {
          ...errorInfo, code: error && error.code, lastError: error,
        })
      }
      last = error
    }

    if (last && last.status === 429 && !(last instanceof ApiRetryError)) {
      rateLimited++
    }
    if (attempt + 1 - rateLimited > MAX_RETRY_LIMIT) {
      warn(`datasync-manager: ${errorInfo.kind} request ${errorInfo.path} gave up after attempt ${attempt} (${describe(last)}), elapsed ${elapsed()}.`)
      throw new ApiRetryError('attempts', last, errorInfo)
    }
    if (wait !== undefined && wait > RETRY_AFTER_MAX) {
      // a longer request than the ceiling waits the ceiling, then asks again. Only the time budget stops it.
      wait = RETRY_AFTER_MAX
    }
    // the header can make the wait longer than the backoff, never shorter
    const delay = Math.max(0, backoff(attempt), wait === undefined ? 0 : wait)
    if (hooks.now() - started + delay > RETRY_BUDGET_MS) {
      warn(`datasync-manager: ${errorInfo.kind} request ${errorInfo.path} gave up after attempt ${attempt} (${describe(last)}), retry time budget used, elapsed ${elapsed()}.`)
      throw new ApiRetryError('budget', last, errorInfo)
    }
    debug(MESSAGES.API.RETRY(basePath, delay))
    if (attempt === 1 || attempt % 10 === 0) {
      warn(`datasync-manager: retry after attempt ${attempt} of ${errorInfo.kind} request ${errorInfo.path} (${describe(last)}), waiting ${Math.round(delay)} ms, elapsed ${elapsed()}.`)
    }
    await hooks.sleep(delay)
    attempt++
  }
}
