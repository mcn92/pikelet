// The Node entry of 'pikelet-wasm/complete': the portable API (public.mjs)
// plus nodeFetch and the disk blob cache, with the reader's behaviour except
// that httpRangeSource defaults to nodeFetch (node:http/node:https, no
// automatic decompression, Content-Encoding other than identity refused)
// instead of the runtime's fetch, which decodes whatever a server labels as
// encoded. Pass options.fetch to choose otherwise.
//
// It also sends range reads to the URL as given (cacheKeyParam: null). The
// per-range ?r= query exists for Chromium's same-URL cache lock, which Node
// does not have, and it breaks every URL whose signature covers its query
// string (S3, R2 and GCS presigned URLs answer 403). And it sends If-Range
// (ifRange: true), which the portable source omits because it costs a page on
// another origin a CORS preflight per read; Node sends none.

import { httpRangeSource as portableHttpRangeSource } from './sources.mjs';
import { nodeFetch } from './node-fetch.mjs';
import { openPack as portableOpenPack } from './index.mjs';

export * from './public.mjs';
export { nodeFetch };
export { diskBlobCache, defaultBlobCacheDir, DEFAULT_BLOB_CACHE_BYTES, DEFAULT_SMALL_CACHE_BYTES } from './blob-cache.node.mjs';

// Node coalesces rerank rows within 64 KiB, not the portable 256 KiB: Node
// runs many requests at once cheaply, so the bytes a wide gap reads cost more
// than the requests it saves. On the 648 MB wiki pack over R2 (100 queries,
// rows uncached), the median query took 781 ms at 64 KiB and 1,490 ms at
// 256 KiB; browsers, where each request costs more, measured the reverse.
export function httpRangeSource(url, options = {}) {
    return portableHttpRangeSource(url, { fetch: nodeFetch, preferredGapBytes: 64 * 1024, cacheKeyParam: null, ifRange: true, ...options });
}

// openPack with Node's transport: URL members and any parent found by
// walking a layer's locators get this entry's httpRangeSource.
export function openPack(location, options = {}) {
    return portableOpenPack(location, {
        fetch: nodeFetch,
        httpRangeSource: (url, sourceOptions = {}) => httpRangeSource(url, { ...(options.fetch ? { fetch: options.fetch } : {}), ...sourceOptions }),
        ...options,
    });
}
