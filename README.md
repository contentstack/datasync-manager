[![Contentstack](https://www.contentstack.com/docs/static/images/contentstack.png)](https://www.contentstack.com/)

Contentstack is a headless CMS with an API-first approach. It is a CMS that developers can use to build powerful cross-platform applications in their favorite languages. Build your application frontend, and Contentstack will take care of the rest. [Read More](https://www.contentstack.com/).

## Contentstack DataSync Manager

Contentstack DataSync lets you sync your Contentstack data with your database, enabling you to save data locally and serve content directly from your database. It is a combination of four powerful modules that is [DataSync Webhook Listener](https://github.com/contentstack/webhook-listener), [DataSync Manager](https://github.com/contentstack/datasync-manager), [DataSync Asset Store Filesystem](https://github.com/contentstack/datasync-asset-store-filesystem), DataSync Content Store — [Filesystem](https://github.com/contentstack/datasync-content-store-filesystem) and [MongoDB](https://github.com/contentstack/datasync-content-store-filesystem).

The DataSync Manager is one of the four important components of Contentstack DataSync. When any publish, unpublish, or delete operations are performed on assets or content, the DataSync Manager fetches the data and sends it to Content Store. It uses Contentstack's Sync APIs to sync data from Contentstack with your preferred database — Filesystem and MongoDB in our case.

### Prerequisite
- nodejs v20+

### Usage

This is how DataSync Manager works with DataSync boilerplate:

```js
const assetStore = require('@contentstack/datasync-asset-store-filesystem')
const contentStore = require('@contentstack/datasync-content-store-filesystem')
const listener = require('@contentstack/webhook-listener')
const syncManager = require('@contentstack/datasync-manager') // <--
const config = require('./config')

// Set asset, content store, listener and config to Datasync Manager
syncManager.setAssetStore(assetStore)
syncManager.setContentStore(contentStore)
syncManager.setListener(listener)
syncManager.setConfig(config)

// start DataSync manager
syncManager.start()
  .then(() => {
    console.log('Contentstack sync started successfully!')
  })
  .catch(console.error)
```
You can replace [@contentstack/datasync-content-store-filesystem](https://www.npmjs.com/package/@contentstack/datasync-content-store-filesystem) used above, with [@contentstack/datasync-content-store-mongodb](https://www.npmjs.com/package/@contentstack/datasync-content-store-mongodb) and switch content store databases.

### Configuration

- Here's a list of contentstack's configuration keys

| Key Name | Default | Description |
| :--- |:---:| :---|
| apiKey | | **Required**. Your stack's API key |
| deliveryToken | | **Required**. Your environment's delivery token |
| sync_token | | Token from where you'd like to start the process |
| pagination_token | | Token from where you'd like to start the process |
| MAX_RETRY_LIMIT | 40 | Maximum number of attempts for one API call (429 answers are not counted). See "Errors from the Sync API" |

- Here's a list of configuration keys for contentstack datasync-manager:

<table>
  <thead>
    <tr>
      <th>Property</th>
      <th>Default</th>
      <th>Description</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>backwardCompatibility</td>
      <td>true</td>
      <td>
        <code>true</code> keeps the behaviour of earlier versions. <code>false</code> turns on the corrected behaviour:
        <ul>
          <li><code>locales</code> becomes an allowlist: only the listed locales are synced, an empty list means all locales. With <code>true</code>, the listed locales are removed and all others are synced.</li>
          <li>One rule for the environment on the first sync and on later syncs: <code>contentstack.environment</code>, then <code>SYNC_ENV</code>, then <code>NODE_ENV</code>, then <code>development</code>. With <code>true</code>, the first sync uses the config value, then <code>NODE_ENV</code>; later syncs use <code>SYNC_ENV</code>, then the config value.</li>
        </ul>
        An explicit <code>false</code> in your config is kept.
      </td>
    </tr>
    <tr>
      <td>cooloff</td>
      <td>3000</td>
      <td>Wait in <code>ms</code> after a sync that a notification started, before the engine checks for notifications that arrived meanwhile. It does not space out <code>Sync API</code> requests or syncs.</td>
    </tr>
    <tr>
      <td>enableAssetReferences</td>
      <td>true</td>
      <td>This is not implemented, you can help: <a href="https://github.com/contentstack/datasync-manager/issues/33" target="_blank">#33</a></td>
    </tr>
    <tr>
      <td>enableContentReferences</td>
      <td>true</td>
      <td>This is not implemented, you can help: <a href="https://github.com/contentstack/datasync-manager/issues/34" target="_blank">#34</a></td>
    </tr>
    <tr>
      <td>limit</td>
      <td>100</td>
      <td>Number of items fetched in each <code>Sync API</code> request made.</td>
    </tr>
    <tr>
      <td>maxsize</td>
      <td>2097152</td>
      <td>Maximum file size of files (ex: .ledger file)</td>
    </tr>
    <tr>
      <td>queue.pause_threshold</td>
      <td>
        7000
      </td>
      <td>The min-max internal queue size of contentstack-sync-manager. The DataSync manager would pause making <code>Sync API</code> requests once the internal queue size exceeds <code>pause_threshold</code> count.</td>
    </tr>
    <tr>
      <td>queue.resume_threshold</td>
      <td>
        4000
      </td>
      <td>The min-max internal queue size of contentstack-sync-manager. The DataSync manager will resume <code>Sync API</code> requests once the queue size goes below <code>resume_threshold</code> count.</td>
    </tr>
    <tr>
      <td>saveFailedItems</td>
      <td>true</td>
      <td>
        When enabled, an item that the content store could not write is saved to <code>unprocessible/failed.json</code> (in the token directory) with the error and the item. Every failed item is a read and a rewrite of that file (up to <code>maxsize</code>), so a long store outage costs disk time. See "Failed items and the saved token" below.
      </td>
    </tr>
    <tr>
      <td>onItemFailure</td>
      <td>record</td>
      <td>
        What to do when an item cannot be processed. <code>record</code>: try the store write again, then write the item to the failed items file, log an error and go on; the saved token moves on. <code>halt</code>: the saved token stops moving until the process is restarted. See "Failed items and the saved token" below.
      </td>
    </tr>
    <tr>
      <td>itemRetries</td>
      <td>2</td>
      <td>How many times a failed store write (and <code>updateContentType</code>) is tried again before the item counts as failed.</td>
    </tr>
    <tr>
      <td>itemRetryDelay</td>
      <td>500</td>
      <td>Wait in <code>ms</code> before the first repeat. It doubles on each repeat, up to 60000 ms. A negative or non numeric value is replaced by the default.</td>
    </tr>
    <tr>
      <td>exitOnUncaughtError</td>
      <td>false</td>
      <td>
        <code>false</code>: an uncaught exception or unhandled rejection is logged and the process stays up. <code>true</code>: the engine stops as it does for <code>SIGTERM</code> and the process exits with code <code>1</code> (run it under a process manager).
      </td>
    </tr>
    <tr>
      <td>processTimeout</td>
      <td>10000</td>
      <td>Longest time in <code>ms</code> for a stop (<code>SIGTERM</code>, <code>SIGINT</code>). Waiting items are stored for the first 80% of it. See "Errors and stopping" below.</td>
    </tr>
    <tr>
      <td>retryInitialSync</td>
      <td>true</td>
      <td>
        <code>true</code>: when the first sync fails because the Sync API was down for longer than the retries, the engine waits and goes on from the last page it fetched, until it succeeds. <code>start()</code> stays pending meanwhile. <code>false</code>: <code>start()</code> rejects.
      </td>
    </tr>
    <tr>
      <td>initialSyncRetryDelay</td>
      <td>60000</td>
      <td>Wait in <code>ms</code> before the first sync is tried again.</td>
    </tr>
    <tr>
      <td>startListenerBeforeSync</td>
      <td>false</td>
      <td>
        <code>false</code>: the listener starts after the initial sync has finished. <code>true</code>: the listener starts before the initial sync, so notifications that arrive during a long initial sync are accepted and run after it.
      </td>
    </tr>
    <tr>
      <td>saveFilteredItems</td>
      <td>
        true
      </td>
      <td>
        When enabled, the app will log items that have been filtered out. Items can be filtered out due to the following:
        <ul>
          <li>Missing required keys</li>
          <li>Language filters applied via config</li>
        </ul>
      </td>
    </tr>
    <tr>
      <td>filters</td>
      <td>
        <ul>
          <li>content_type_uid</li>
          <li>locale</li>
          <li>type</li>
          <li>start_from</li>
        </ul>
      </td>
      <td>
        Filters allow you to narrow down the items that'd be returned by the SYNC API response.
        Ex:
        <code>{filters: {content_type_uid: ['blogs'], locale: ['en-us']}}</code>
        The Sync API has no <code>action</code> filter. Use <code>type</code> (for example <code>entry_published</code>) to select event types.
        Every filter value is an array of strings, for example <code>start_from: ['2026-01-01T00:00:00.000Z']</code>. Filters are sent on the first sync only.
      </td>
    </tr>
  </tbody>
</table>

And here's an example to get you started:
```js
{
  // example to override default values
  contentstack: {
    apiKey: '',
    deliveryToken: '',
    MAX_RETRY_LIMIT: 5
  },
  syncManager: {
    cooloff: 2000,
    limit: 80,
    filters: {
      content_type_uid: ['blogs'],
      locale: ['es-es', 'en-us']
    }
  }
}
```

### Environment Variables

The following environment variables can be used to customize the behavior of Contentstack DataSync Manager:

| Variable      | Description                                                                 | Default                |
|--------------|-----------------------------------------------------------------------------|------------------------|
| `TOKEN_PATH` | Path to the directory where token/checkpoint/ledger files are stored.        | Project root directory |
| `PLUGIN_PATH`| Path to the directory where plugins are loaded from.                         | Project root directory |
| `NODE_ENV`   | Node.js environment (affects config/environment selection).                  | `development`          |
| `SYNC_ENV`   | Overrides the environment used for sync operations. See `backwardCompatibility` for the order. | Value of `NODE_ENV`    |
| `KILLDURATION`| Longest time (in ms) for a stop (overrides `syncManager.processTimeout`). | Value from config      |

**Note:**
- `TOKEN_PATH` is especially useful for storing token data in a custom directory (e.g., for selective re-syncing based on timestamps).
- If a relative path is provided, it is resolved from the project root.
- These variables can be set in your shell or in your process manager configuration.

### Failed items and the saved token

The engine writes the saved token (`.token` and `.checkpoint`, with the kind of token: `sync_token` or `pagination_token`) only when every item of a Sync API page has been stored. A page with no items also moves the token. The token written is the one that follows the page.

An item counts as failed when any step of it fails: a `beforeSync` or `afterSync` plugin, the asset download (it runs inside the asset store), the content store write (`publish`, `unpublish`, `delete`) or `updateContentType`. The store write and `updateContentType` are tried again `itemRetries` times (default 2) with a wait that starts at `itemRetryDelay` ms (default 500) and doubles. Plugin failures are not repeated. An `afterSync` plugin that fails after the item was stored still records the item as failed (the error text shows where it failed).

Then `onItemFailure` decides:

- `record` (default): the error is logged, a `notifications` `error` event is emitted, the item is written to `unprocessible/failed.json` (awaited, one write at a time, before the token can move) and the engine goes on. **The engine never replays a recorded item.** The saved token moves past it, so a later sync does not fetch it again. A store outage therefore records every item of that time, one by one, and the token moves on: after an outage of an hour, the store misses everything of that hour until you repair it. If `saveFailedItems` is `false`, nothing is written and the item is only logged. If the write to the failed items file itself fails, the token is held back as in `halt`. A `failed.json` that cannot be read is renamed to `failed-corrupt-<time>.json` and a new file is started.
  - The file is in the token directory (`TOKEN_PATH`, or the default folder next to the package) under `unprocessible/`. It is a JSON list. A record is `{ checkpoint, data, error, timestamp }`: `data` is the formatted item as the store received it (without the content type schema; for an entry `uid`, `locale`, `_content_type_uid`, the fields), `error` has `message`, `name`, `stack` and, when there is one, `code` and `status`. A file that passes `maxsize` is continued in `failed-1.json`, `failed-2.json`, and so on.
  - To recover: fix the cause, then bring the recorded content back. Either publish the affected entries or assets again in the CMS (they arrive as new events), or run a full sync of the affected content types (`filters: { content_type_uid: [...] }` on a clean start; a full sync does not see deletes made in between, so clear what must not remain). Or write the recorded `data` to the store yourself. Use `halt` if you prefer a stop to a gap.
- `halt`: the saved token stops moving until the process is restarted. The engine keeps going with later items. After a restart the engine continues from the last saved token and fetches the failed item again. The cost: one transient error early in a large first sync means no token is saved, so a restart starts the sync again from the beginning, and an item that always fails blocks the saved token across restarts until it is fixed. Content store writes must be safe to repeat.

When `checkpoint.enabled` is `true`, the saved token is sent as the kind it was saved as. A file from an older version has no kind and is sent as `sync_token`.

### Errors and stopping

- A later sync that fails rejects the call to `poke()`, emits a `sync-error` event on `notifications`, and releases the engine so the next notification starts a new sync.
- A first sync that fails emits `sync-error` too. If the retries gave up (`ApiRetryError`), the engine tries again after `initialSyncRetryDelay` ms, from the last page it fetched, until it succeeds. `start()` stays pending during that time, so watch `sync-error` or the log, not only `start()`. Any other error (for example 400, 401 or error 141) rejects `start()`: the listener does not start, so nothing wakes the engine. To exit, send the process a signal in your `catch` (`process.kill(process.pid, 'SIGTERM')`): items that are already fetched are stored first, and the exit code is `0`. `process.exit()` drops them. A host name that does not exist looks like an outage, so with a wrong `contentstack.host` `start()` stays pending: watch `sync-error`. `retryInitialSync: false` makes every failure reject.
- The first sync goes on with the token of the last page. If the page itself was answered and only its content type call failed, a server that deletes used tokens refuses that token (error 141).
- On `SIGTERM` or `SIGINT` the engine requests no new page, finishes the page it is fetching, stores the waiting items and exits with code `0`. The whole stop takes at most `syncManager.processTimeout` ms (default 10000): the first 80% for waiting items, the rest for the item in progress. What is left is dropped, and the saved token does not move past it. Two items in a row that fail during a stop also hold the token and end the stop early (the store is probably stopping too). If the first of the two was the last item of a page, the token may already be past it: that item is in the failed items file. If an API call waits for its next retry, the stop waits for it too, up to the 80%. The process is not aborted. Give your process manager a longer stop time than `processTimeout`.
- **A stop is not always safe.** Up to `queue.pause_threshold` items (default 7000), plus one page, wait in memory during a large sync. Usually a restart fetches dropped items again from the saved token. Some servers delete a token once it was used. There the saved token is refused after a stop that dropped items or ended early, and after a crash or `kill -9` with items waiting (error 141, see below), and you need a full sync. To lower the risk raise `processTimeout` or lower `queue.pause_threshold` and `queue.resume_threshold`.
- An uncaught exception or an unhandled rejection is logged. By default (`exitOnUncaughtError: false`) the process stays up: these handlers see errors of your whole application, and the engine does not lock itself. If the sync gate is held while no sync is running, it is released so the next notification can sync. With `exitOnUncaughtError: true` the engine stops the same way as for `SIGTERM` and the process exits with code `1`. Run it under a process manager that starts it again.

### Errors from the Sync API

Requests are retried with exponential backoff and jitter. These keys go in the `contentstack` config:

| Key | Default | Meaning |
|---|---|---|
| `MAX_RETRY_LIMIT` | 40 | Maximum number of attempts for one API call. A 429 answer is not counted. `1` switches retries off, except for a 429. `0` is not allowed (see below) |
| `RETRY_DELAY_BASE` | 200 | First wait between attempts, in ms. The wait doubles on each attempt |
| `RETRY_DELAY_MAX` | 30000 | Cap for one wait, in ms |
| `RETRY_BUDGET_MINUTES` | 30 | Total time one call may spend retrying. For every failure except 429, the attempt limit or this budget ends the retries, whichever comes first. For a 429 only this budget ends them |
| `TIMEOUT` | 30000 | Idle socket timeout, in ms. A timeout is retried like a network error |
| `RETRY_AFTER_MAX` | 300000 (5 minutes) | Longest `Retry-After` that is honoured, in ms. A longer one waits this long and the call asks again |
| `MAX_RESPONSE_MB` | 512 | Largest response, in MB, counted before and after decoding. A larger body is refused with `ApiError` code `ETOOLARGE` |

A retry or timeout value that is not a finite number at or above its minimum (`MAX_RETRY_LIMIT` 1, `RETRY_DELAY_BASE` 1, `RETRY_DELAY_MAX` 1, `RETRY_BUDGET_MINUTES` 0.01, `TIMEOUT` 100, `RETRY_AFTER_MAX` 1, `MAX_RESPONSE_MB` 1) is replaced by its default and one warning is logged. A numeric string is accepted. A missing, `null` or empty value uses the default without a warning. The cap `RETRY_DELAY_MAX` is never below `RETRY_DELAY_BASE`.

Retried: HTTP status 408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 530 (526 and 527 are not retried), a response with status 200 to 299 whose body cannot be decoded or is not JSON (a transient fault: an HTML error page, a cut body), and the network errors `ECONNRESET`, `ETIMEDOUT`, `ECONNREFUSED`, `ENOTFOUND`, `ENETUNREACH`, `EAI_AGAIN`, `EPIPE`, `EHOSTUNREACH` and "socket hang up". A `Retry-After` header (seconds or an HTTP date) is honoured in full up to `RETRY_AFTER_MAX`; the wait is never shorter than the normal backoff, so `Retry-After: 0` does not give a tight loop. A 429 is not limited by the attempt count: it is retried until the time budget ends the call, so a long rate limit that clears still succeeds. Other statuses are not retried. A permanently broken body on a 200 uses up the retry limit before the call fails (about 12 minutes at the defaults).

The retries are logged with `logger.warn`: on the first retry, then every tenth attempt (10, 20, 30), and when the call gives up (attempt limit or time budget). A line has the status or error code, the attempt, the elapsed time, the kind of call and the path without the query. It never has a token.

A failed call rejects with one of these classes, exported from the package entry:

- `ApiError`: `status`, `errorCode`, `errors`, `kind` (`sync`, `content_type` or `other`), `path`, `body`, `code`.
- `ApiRetryError` (an `ApiError`): the retries ended. `reason` is `attempts` or `budget`, `lastError` is the last failure.
- `InvalidTokenParameterError` (an `ApiError`): status 422 with error code 141. `parameter` is `sync_token` or `pagination_token`, the one the server does not accept.

All of them are emitted as `sync-error` on `notifications`. They reject `poke()`. They reject `start()` too, except an `ApiRetryError` while `retryInitialSync` is `true`: then the first sync stays in progress and is tried again. In every other case the next notification can start a sync.

**If the server rejects the saved token (error 141).** The engine does not start a full sync by itself: a full sync does not remove content that was deleted while the engine was not syncing, so that decision is yours. The `sync-error` event carries the error and `{ tokenParameter }`, and every later sync fails the same way until the token is replaced (the engine keeps using the same token). To recover: stop the process; decide whether you need a clean store (a full sync does not see deletes made in the gap, so clear the store if deleted content must not remain); delete the `.token` and `.checkpoint` files in `TOKEN_PATH`, and remove `sync_token` and `pagination_token` from your config; start the process again. It runs a full sync.

A publish event for a content type that no longer exists (the schema call ends with status 422 and error code 118) does not block the sync. The publish events of that content type are skipped, an error is logged and they are written to the failed items file (see `saveFailedItems`), one after the other. Delete and unpublish events of the same content type are still applied. Any other answer to the schema call (another 422, a 404, a retry error) fails the page as before.

The engine needs Node.js `^20.17.0 || >=22.9.0` (`engines` in `package.json`).

**Before you upgrade:** this version raises the supported Node.js range from `>=8` to `^20.17.0 || >=22.9.0`. Check the Node.js version of every install before you upgrade.

### Format Sync API items yourself

`formatSyncItem(item, options)` is exported from the package entry. It turns one item of a Sync API response into what the engine hands to the content store, without module state and without changing its input:

```js
const { formatSyncItem } = require('@contentstack/datasync-manager')
const { action, data, schema } = formatSyncItem(item, { contentType, syncedAt })
// store[action](data); schema, when defined, goes to store.updateContentType(schema)
```

Options: `contentType` (the content type schema, used for entry publish events only, `formatSyncItem` does not attach it to delete or unpublish events; the engine attaches it to every item of a group that has a publish event), `syncedAt` (ISO time for `_synced_at`, default now), `actions`, `unwanted`, `branch`.

### Further Reading

- [Getting started with Contentstack DataSync](https://www.contentstack.com/docs/guide/synchronization/contentstack-datasync)
- [Contentstack DataSync](https://www.contentstack.com/docs/guide/synchronization/contentstack-datasync/configuration-files-for-contentstack-datasync) doc lists the configuration for different modules


### Support and Feature requests

If you have any issues working with the library, please file an issue here at Github.
You can send us an e-mail at support@contentstack.com if you have any support or feature requests. Our support team is available 24/7 on the intercom. You can always get in touch and give us an opportunity to serve you better!


### Licence

This repository is published under the [MIT](LICENSE) license.
