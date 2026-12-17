/*!
* Contentstack DataSync Manager
* Copyright (c) 2019 Contentstack LLC
* MIT Licensed
*/

/**
 * @description Default application's internal config
 */
export const config = {
  assetStore: {},
  contentStore: {
    unwanted: {
      asset: {
        _in_progress: true,
        _type: true,
        content_type_uid: true,
        data: true,
        publish_details: true,
      },
      contentType: {
        content_type_uid: true,
      },
      entry: {
        _content_type: true,
        _in_progress: true,
        _type: true,
        content_type_uid: true,
        data: true,
        publish_details: true,
      },
    },
  },
  contentstack: {
    MAX_RETRY_LIMIT: 40,  // maximum number of attempts per API call (a 429 is not counted), or until the budget below ends
    TIMEOUT: 30000,  // 30 seconds - can be overridden by user config
    RETRY_DELAY_BASE: 200,  // Base delay for retry logic - can be overridden by user config
    RETRY_DELAY_MAX: 30000,  // Cap for one wait between attempts, in milliseconds
    RETRY_BUDGET_MINUTES: 30,  // Total time one API call may spend retrying
    actions: {
      delete: 'delete',
      publish: 'publish',
      unpublish: 'unpublish',
    },
    apis: {
      content_types: '/v3/content_types/',
      sync: '/v3/stacks/sync',
    },
    host: 'cdn.contentstack.io',
    options: 'ig',
    port: 443,
    protocol: 'https:',
    query: {
      include_global_field_schema: true,
    },
    regexp: {
      asset_pattern: {
        options: 'ig',
        url: 'https://(assets|images).contentstack.io/v3/assets/(.*?)/(.*?)/(.*?)/(.*)',
      },
      rte_asset_pattern_1: {
        options: 'ig',
        url: 'https://(assets|images).contentstack.io/v3/assets/(.*?)/(.*?)/(.*?)/(.*?)(?=")',
      },
      rte_asset_pattern_2: {
        options: 'g',
        url: 'https://(assets|images).contentstack.io/v3/assets/(.*?)/(.*?)/(.*?)/(.*?)(.*)',
      },
    },
    verbs: {
      get: 'GET',
    },
  },
  listener: {},
  locales: [],
  plugins: [
    {
      disabled: true,
      name: '_cs_internal_transform_entries',
      // path: '',
      options: {
        // other overrides...
      },
    },
    {
      disabled: true,
      name: '_cs_internal_transform_schemas',
      options: {
        logAssetPaths: true,
        logReferencePaths: true,
        // other overrides...
      },
    },
    {
      disabled: true,
      name: '_cs_internal_save_rte_markdown_assets',
      options: {
        // other overrides...
      },
    },
  ],
  syncManager: {
    // true keeps the old behaviour for locales (listed locales are removed) and for the environment rule.
    // false makes 'locales' an allowlist and uses one environment rule. See the README.
    backwardCompatibility: true,
    cooloff: 3000,
    // false (default): an uncaught exception or unhandled rejection is logged and the process stays up.
    // true: the engine stops as it does for a signal and the process exits with code 1.
    exitOnUncaughtError: false,
    inet: {
      dns: '8.8.8.8',
      host: 'contentstack.io',
      // DNS port
      port: 53,
      retries: 5,
      retryIncrement: 5 * 1000,
      retryTimeout: 90 * 1000,
      timeout: 30 * 1000,
      type: 'A',
    },
    // true (default): a first sync that fails because the Sync API is down for longer than the retries is tried
    // again 'initialSyncRetryDelay' ms after the retries gave up. false: start() rejects.
    retryInitialSync: true,
    initialSyncRetryDelay: 60 * 1000,
    // What happens when an item cannot be processed. Store write attempts are repeated 'itemRetries' times,
    // the wait before the first repeat is 'itemRetryDelay' ms and doubles each time.
    itemRetries: 2,
    itemRetryDelay: 500,
    limit: 100,
    // 'record' (default): save the item to the failed items file and go on. 'halt': the saved token stops
    // moving until the process is restarted.
    onItemFailure: 'record',
    markdown: {
      breaks: true,
      gfm: true,
      smartLists: true,
      tables: true,
      xhtml: false,
    },
    // max file sizes in bytes
    maxsize: 2097152,
    // longest time for a stop after a signal. The waiting items are stored for the first 80% of it.
    processTimeout: 10 * 1000,
    queue: {
      pause_threshold: 7000,
      resume_threshold: 4000,
    },
    saveFailedItems: true,
    saveFilteredItems: true,
    // false (default): the listener starts after the initial sync. true: it starts before it.
    startListenerBeforeSync: false,
  },
  checkpoint: {
    enabled: false, // Set to true if you want to enable checkpoint
    filePath: ".checkpoint",
    preserve: false // Set to true if you want to preserve the checkpoint file during clean operation
  },
}
