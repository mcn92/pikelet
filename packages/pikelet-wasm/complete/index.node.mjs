// The Node entry of 'pikelet-wasm/complete': the portable reader, except
// that httpRangeSource defaults to nodeFetch (node:http/node:https, no
// automatic decompression, Content-Encoding other than identity refused)
// instead of the runtime's fetch, which decodes whatever a server labels as
// encoded. Pass options.fetch to choose otherwise.

import { httpRangeSource as portableHttpRangeSource } from './sources.mjs';
import { nodeFetch } from './node-fetch.mjs';

export * from './index.mjs';
export { nodeFetch };
export { diskBlobCache, defaultBlobCacheDir, DEFAULT_BLOB_CACHE_BYTES, DEFAULT_SMALL_CACHE_BYTES } from './blob-cache.node.mjs';

// Node coalesces rerank rows within 64 KiB, not the portable 256 KiB: Node
// runs many requests at once cheaply, so the bytes a wide gap reads cost more
// than the requests it saves. On the 648 MB wiki pack over R2 (100 queries,
// rows uncached), the median query took 781 ms at 64 KiB and 1,490 ms at
// 256 KiB; browsers, where each request costs more, measured the reverse.
export function httpRangeSource(url, options = {}) {
    return portableHttpRangeSource(url, { fetch: nodeFetch, preferredGapBytes: 64 * 1024, ...options });
}
