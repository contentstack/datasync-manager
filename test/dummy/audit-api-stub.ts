import { EventEmitter } from 'events'
const https = require('https')

export interface IStep {
  status?: number
  body?: string | Buffer
  headers?: any
  error?: { code?: string, message?: string }
  hang?: boolean
  // body split in pieces, one 'data' event each
  chunks?: Buffer[]
  // after the first chunk the response emits 'error'
  resError?: { code?: string, message?: string }
  // after the first chunk the response closes without 'end'
  closeEarly?: boolean
  // after the first chunk the idle timeout fires
  timeoutAfterChunk?: boolean
  // after 'end' the request emits 'error' or the idle timeout fires
  afterEnd?: 'error' | 'timeout'
  // runs when the request is sent, for example to move a fake clock
  onCall?: () => void
}

export interface IFakeCall {
  options: any
  req: any
}

/**
 * Replaces https.request with a fake. Each call consumes the next step.
 * No socket, no port, no network.
 */
export const stubHttps = (steps: IStep[]) => {
  const calls: IFakeCall[] = []
  const spy = jest.spyOn(https, 'request').mockImplementation(((options: any, cb: any) => {
    const step = steps[Math.min(calls.length, steps.length - 1)]
    const req: any = new EventEmitter()
    req.timeoutCb = undefined
    req.destroyed = false
    req.setTimeout = (_ms: number, fn: any) => { req.timeoutCb = fn; return req }
    req.destroy = (err?: Error) => {
      req.destroyed = true
      process.nextTick(() => req.emit('error', err || new Error('socket hang up')))
      return req
    }
    req.end = () => {
      if (step.onCall) {
        step.onCall()
      }
      process.nextTick(() => {
        if (step.hang || req.destroyed) {
          return
        }
        if (step.error) {
          const err: any = new Error(step.error.message || step.error.code)
          err.code = step.error.code
          return req.emit('error', err)
        }
        const res: any = new EventEmitter()
        res.statusCode = step.status
        res.headers = step.headers || {}
        res.setEncoding = () => res
        res.destroy = () => res
        res.resume = () => res
        cb(res)
        const buf = Buffer.isBuffer(step.body) ? step.body : Buffer.from(step.body || '')
        const pieces: Buffer[] = step.chunks || (buf.length ? [buf] : [])
        process.nextTick(() => {
          if (pieces.length) {
            res.emit('data', pieces[0])
          }
          if (step.resError) {
            const err: any = new Error(step.resError.message || step.resError.code)
            err.code = step.resError.code
            return res.emit('error', err)
          }
          if (step.closeEarly) {
            return res.emit('close')
          }
          if (step.timeoutAfterChunk) {
            req.timeoutCb()
            return
          }
          pieces.slice(1).forEach((piece) => res.emit('data', piece))
          res.emit('end')
          res.emit('close')
          if (step.afterEnd === 'error') {
            req.emit('error', Object.assign(new Error('late'), { code: 'ECONNRESET' }))
          } else if (step.afterEnd === 'timeout') {
            req.timeoutCb()
          }
        })
      })
      return req
    }
    calls.push({ options, req })

    return req
  }) as any)

  return { calls, spy }
}

export const flush = () => new Promise((resolve) => setImmediate(resolve))
