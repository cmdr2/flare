// Flare fetch proxy: a Web Fetch compatible wrapper around the native Rust
// HTTP transport (`flare_http_request`).
//
// The browser normally blocks cross-origin requests without CORS headers.
// Flare is a local runtime, so cross-origin http(s) requests are proxied
// through Rust instead. Everything else (same-origin requests, non-http
// schemes, and Tauri's own IPC traffic) falls through to the original fetch().

const HTTP_COMMAND = 'flare_http_request';
const SKIP_RESPONSE_BODY_STATUSES = new Set([101, 204, 205, 304]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const INTERNAL_HOSTS = new Set([
  'ipc.localhost',
  'tauri.localhost',
  'asset.localhost',
  'assets.localhost'
]);

let installed = false;
let nativeFetch = null;
let invokingTransport = false;
let pageOrigin = null;

function encodeBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function toUint8Array(value) {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value);
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length > 0 && keys.every((key) => /^\d+$/.test(key))) {
      return Uint8Array.from(keys.map((key) => value[key]));
    }
  }
  throw new TypeError('Failed to fetch: invalid transport response');
}

function parseTransportResponse(value) {
  const bytes = toUint8Array(value);
  if (bytes.byteLength < 4) {
    throw new TypeError('Failed to fetch: invalid transport response');
  }
  const metaLength =
    ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  if (4 + metaLength > bytes.byteLength) {
    throw new TypeError('Failed to fetch: invalid transport response');
  }
  const metaText = new TextDecoder().decode(bytes.subarray(4, 4 + metaLength));
  let meta;
  try {
    meta = JSON.parse(metaText);
  } catch (_error) {
    throw new TypeError('Failed to fetch: invalid transport metadata');
  }
  return {
    meta,
    body: bytes.subarray(4 + metaLength)
  };
}

function abortReason(signal) {
  if (signal && 'reason' in signal && signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw abortReason(signal);
  }
}

function describeTransportError(error) {
  if (typeof error === 'string') {
    return error;
  }
  if (error && typeof error === 'object') {
    if (typeof error.message === 'string' && error.message) {
      return error.message;
    }
    try {
      return JSON.stringify(error);
    } catch (_jsonError) {
      return String(error);
    }
  }
  return String(error);
}

function asNetworkError(error) {
  const detail = describeTransportError(error);
  const wrapped = new TypeError(detail ? `Failed to fetch: ${detail}` : 'Failed to fetch');
  wrapped.cause = error;
  return wrapped;
}

function invokeTransport(payload, signal) {
  if (signal && signal.aborted) {
    return Promise.reject(abortReason(signal));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      callback(value);
    };
    const onAbort = () => finish(reject, abortReason(signal));
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    let pending;
    invokingTransport = true;
    try {
      const core = globalThis.__TAURI__?.core;
      if (!core || typeof core.invoke !== 'function') {
        throw new TypeError('Tauri runtime unavailable');
      }
      pending = core.invoke(HTTP_COMMAND, { request: payload });
    } catch (error) {
      invokingTransport = false;
      finish(reject, asNetworkError(error));
      return;
    }
    invokingTransport = false;

    Promise.resolve(pending).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, asNetworkError(error))
    );
  });
}

function extractUrl(input) {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  if (input && typeof input === 'object' && typeof input.url === 'string') {
    return input.url;
  }
  return String(input);
}

function baseUrl() {
  const doc = globalThis.document;
  if (doc && typeof doc.baseURI === 'string' && doc.baseURI) {
    return doc.baseURI;
  }
  const location = globalThis.location;
  if (location && typeof location.href === 'string' && location.href) {
    return location.href;
  }
  return undefined;
}

function shouldProxy(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return false;
  }
  if (pageOrigin && pageOrigin !== 'null' && url.origin === pageOrigin) {
    return false;
  }
  if (INTERNAL_HOSTS.has(url.hostname.toLowerCase())) {
    return false;
  }
  return true;
}

function stripHash(href) {
  try {
    const url = new URL(href);
    url.hash = '';
    return url.href;
  } catch (_error) {
    return href;
  }
}

function attachResponseMetadata(response, metadata) {
  Object.defineProperties(response, {
    url: {
      configurable: true,
      enumerable: false,
      value: metadata.url
    },
    redirected: {
      configurable: true,
      enumerable: false,
      value: metadata.redirected
    },
    type: {
      configurable: true,
      enumerable: false,
      value: metadata.type
    }
  });
  Object.defineProperty(response, 'clone', {
    configurable: true,
    writable: true,
    value: function clone() {
      const copy = Response.prototype.clone.call(this);
      attachResponseMetadata(copy, metadata);
      return copy;
    }
  });
  return response;
}

async function proxiedFetch(input, init) {
  if (invokingTransport) {
    return nativeFetch(input, init);
  }

  let requestedUrl;
  try {
    requestedUrl = new URL(extractUrl(input), baseUrl());
  } catch (_error) {
    return nativeFetch(input, init);
  }
  if (!shouldProxy(requestedUrl)) {
    return nativeFetch(input, init);
  }

  const request = new Request(input, init);
  let requestUrl;
  try {
    requestUrl = new URL(request.url);
  } catch (_error) {
    requestUrl = requestedUrl;
  }
  if (!shouldProxy(requestUrl)) {
    return nativeFetch(request);
  }
  if (
    request.mode === 'same-origin' &&
    pageOrigin &&
    pageOrigin !== 'null' &&
    requestUrl.origin !== pageOrigin
  ) {
    return nativeFetch(request);
  }

  const signal = request.signal;
  throwIfAborted(signal);

  const headers = [];
  for (const [name, value] of request.headers.entries()) {
    headers.push([name, value]);
  }

  let body = null;
  if (request.body !== null) {
    const buffer = await request.arrayBuffer();
    throwIfAborted(signal);
    body = encodeBase64(new Uint8Array(buffer));
  }

  const rawResponse = await invokeTransport(
    {
      url: requestUrl.href,
      method: request.method,
      headers,
      body,
      redirect: request.redirect
    },
    signal
  );
  throwIfAborted(signal);

  const { meta, body: responseBytes } = parseTransportResponse(rawResponse);
  const status = Number(meta.statusCode);
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new TypeError(`Failed to fetch: invalid HTTP status ${meta.statusCode}`);
  }
  if (request.redirect === 'error' && REDIRECT_STATUSES.has(status)) {
    throw new TypeError('Failed to fetch: redirect not allowed');
  }

  const responseHeaders = new Headers(Array.isArray(meta.headers) ? meta.headers : []);
  const hasNoBody =
    request.method === 'HEAD' || SKIP_RESPONSE_BODY_STATUSES.has(status);
  const response = new Response(hasNoBody ? null : responseBytes, {
    status,
    statusText: meta.statusMessage || '',
    headers: responseHeaders
  });

  const finalUrl = typeof meta.url === 'string' && meta.url ? meta.url : requestUrl.href;
  return attachResponseMetadata(response, {
    url: finalUrl,
    redirected: stripHash(finalUrl) !== stripHash(requestUrl.href),
    type: 'cors'
  });
}

export function installFetchProxy() {
  if (installed || globalThis.fetch?.__flareFetchProxy === true) {
    installed = true;
    return;
  }
  if (typeof globalThis.fetch !== 'function') {
    throw new Error('fetch is not available in this environment');
  }
  nativeFetch = globalThis.fetch.bind(globalThis);
  const location = globalThis.location;
  pageOrigin = location && typeof location.origin === 'string' ? location.origin : null;
  proxiedFetch.__flareFetchProxy = true;
  globalThis.fetch = proxiedFetch;
  installed = true;
}

export function uninstallFetchProxy() {
  if (!installed) {
    return;
  }
  if (nativeFetch) {
    globalThis.fetch = nativeFetch;
  }
  installed = false;
  pageOrigin = null;
}

export default installFetchProxy;
