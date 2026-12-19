// Wire recorder: replaces globalThis.fetch with an HTTP/1.1 client that records the bytes
// each request puts on the wire. The SDK only talks to relays through fetch, so this sees
// every Matrix and beacon/info call without changing SDK code.
import http from 'node:http'
import https from 'node:https'
import zlib from 'node:zlib'

// Chrome's default. The relay decides whether to compress.
export const BROWSER_ACCEPT_ENCODING = 'gzip, deflate, br, zstd'
const DEFAULT_PREFLIGHT_MAX_AGE_S = 5 // Chrome default when Access-Control-Max-Age is absent

const decoders = {
  gzip: zlib.gunzipSync,
  deflate: zlib.inflateSync,
  br: zlib.brotliDecompressSync,
  zstd: zlib.zstdDecompressSync
}

/** Replace Matrix identifiers so requests group by endpoint. */
export function pathTemplate(pathname) {
  const path = decodeURIComponent(pathname)
    .replace(/^\/_matrix\/client\/(r0|v3)/, '')
    .replace(/\/rooms\/![^/]+/, '/rooms/{roomId}')
    .replace(/\/send\/([^/]+)\/[^/]+$/, '/send/$1/{txnId}')
    .replace(
      /\/user\/@[^/]+\/filter(\/[^/]+)?$/,
      (_m, id) => `/user/{userId}/filter${id ? '/{filterId}' : ''}`
    )

  return path
}

function isSimpleRequest(method, headers) {
  if (!['GET', 'HEAD', 'POST'].includes(method)) {
    return false
  }
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase()
    if (['accept', 'accept-language', 'content-language'].includes(key)) {
      continue
    }
    if (key === 'content-type') {
      const type = value.split(';')[0].trim().toLowerCase()
      if (
        ['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain'].includes(type)
      ) {
        continue
      }
    }

    return false
  }

  return true
}

const size = (value) => (value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value)))

/**
 * Split a /sync body into the parts a Beacon client reads and the parts it ignores.
 * Shares overlap with nothing except `unsigned`, which is also counted inside its event.
 */
export function analyzeSync(body, ownUserId) {
  const parts = {}
  const add = (key, bytes) => {
    if (bytes > 0) {
      parts[key] = (parts[key] ?? 0) + bytes
    }
  }
  const event = (prefix, item) => {
    const mine = item.sender === ownUserId ? 'own' : 'peer'
    const kind =
      item.type === 'm.room.message'
        ? `message.${mine}`
        : item.state_key !== undefined
          ? 'state-event'
          : item.type
    add(`${prefix}.${kind}`, size(item))
    add('(overlay) unsigned', size(item.unsigned))
  }
  for (const [key, value] of Object.entries(body)) {
    if (key !== 'rooms') {
      add(key, size(value))
      continue
    }
    for (const [section, rooms] of Object.entries(value)) {
      for (const room of Object.values(rooms)) {
        for (const [roomKey, roomValue] of Object.entries(room)) {
          if (roomKey === 'timeline') {
            roomValue.events.forEach((item) => event(`rooms.${section}.timeline`, item))
            add(
              `rooms.${section}.timeline.(prev_batch,limited)`,
              size({ ...roomValue, events: [] })
            )
          } else if (roomKey === 'state' || roomKey === 'invite_state') {
            roomValue.events.forEach((item) => event(`rooms.${section}.${roomKey}`, item))
          } else {
            add(`rooms.${section}.${roomKey}`, size(roomValue))
          }
        }
      }
    }
  }

  return parts
}

function headerBlockBytes(lines) {
  return Buffer.byteLength(lines.map((line) => `${line}\r\n`).join('') + '\r\n')
}

function rawRequest(url, { method, headers, body, signal, agent }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const transport = target.protocol === 'https:' ? https : http
    const request = transport.request(target, { method, headers, agent, signal }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        const rawHeaders = []
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          rawHeaders.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`)
        }
        resolve({
          status: response.statusCode,
          statusText: response.statusMessage,
          headerBytes: headerBlockBytes([
            `HTTP/1.1 ${response.statusCode} ${response.statusMessage}`,
            ...rawHeaders
          ]),
          headers: response.headers,
          wire: Buffer.concat(chunks)
        })
      })
    })
    request.on('error', reject)
    if (body !== undefined) {
      request.write(body)
    }
    request.end()
  })
}

/**
 * Install the recorder.
 *
 * @param {object} options
 * @param {(url: URL) => string} [options.rewrite] map a relay URL to the server that answers it
 * @param {string} [options.origin] page origin; when set, non-simple requests get a modelled CORS preflight
 * @param {(record: object, exchange: object) => void} [options.capture] receives full exchanges (calibration)
 */
export function installRecorder({ rewrite, origin, capture } = {}) {
  const records = []
  const preflightCache = new Map()
  const agents = {
    'http:': new http.Agent({ keepAlive: true }),
    'https:': new https.Agent({ keepAlive: true })
  }
  const state = { phase: 'init' }
  const t0 = performance.now()

  const send = async (url, method, headers, body, signal, extra) => {
    const original = new URL(url)
    const target = rewrite ? rewrite(original) : url
    const requestLines = [
      `${method} ${original.pathname}${original.search} HTTP/1.1`,
      `Host: ${original.host}`,
      ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`)
    ]
    if (body !== undefined) {
      requestLines.push(`Content-Length: ${Buffer.byteLength(body)}`)
    }
    const record = {
      phase: state.phase,
      method,
      host: original.host,
      template: original.pathname.startsWith('/_synapse/client/beacon/info')
        ? '/beacon/info'
        : pathTemplate(original.pathname),
      query: [...original.searchParams.keys()].sort().join(','),
      filter: original.searchParams.has('filter'),
      requestBytes:
        headerBlockBytes(requestLines) + (body === undefined ? 0 : Buffer.byteLength(body)),
      requestBodyBytes: body === undefined ? 0 : Buffer.byteLength(body),
      start: performance.now() - t0,
      ...extra
    }
    try {
      const response = await rawRequest(target, {
        method,
        headers,
        body,
        signal,
        agent: agents[new URL(target).protocol]
      })
      const encoding = response.headers['content-encoding']
      const decoded =
        encoding && decoders[encoding] ? decoders[encoding](response.wire) : response.wire
      Object.assign(record, {
        status: response.status,
        responseHeaderBytes: response.headerBytes,
        responseWireBytes: response.wire.length,
        responseBodyBytes: decoded.length,
        encoding: encoding ?? 'identity',
        duration: performance.now() - t0 - record.start
      })
      if (
        method !== 'OPTIONS' &&
        response.status === 200 &&
        (record.template === '/login' || record.template === '/sync')
      ) {
        const json = JSON.parse(decoded.toString('utf8'))
        if (record.template === '/login') {
          state.userId = json.user_id
        } else {
          record.sync = analyzeSync(json, state.userId)
        }
      }
      records.push(record)
      capture?.(record, {
        url: original.href,
        method,
        requestHeaders: headers,
        requestBody: body,
        responseHeaders: response.headers,
        responseBody: decoded.toString('utf8')
      })

      return { response, decoded }
    } catch (error) {
      Object.assign(record, {
        status: error?.name === 'AbortError' ? 'aborted' : 'error',
        responseHeaderBytes: 0,
        responseWireBytes: 0,
        responseBodyBytes: 0,
        encoding: 'none',
        duration: performance.now() - t0 - record.start
      })
      records.push(record)
      throw error
    }
  }

  const preflight = async (url, method, headers, signal) => {
    const key = `${method} ${url}`
    const cached = preflightCache.get(key)
    if (cached && cached > performance.now()) {
      return
    }
    const requested = Object.keys(headers)
      .map((name) => name.toLowerCase())
      .filter((name) => !['accept', 'accept-encoding'].includes(name))
      .sort()
      .join(',')
    const preflightHeaders = {
      Origin: origin,
      'Access-Control-Request-Method': method,
      ...(requested ? { 'Access-Control-Request-Headers': requested } : {})
    }
    const { response } = await send(url, 'OPTIONS', preflightHeaders, undefined, signal, {
      preflight: true
    })
    const maxAge = Number(response.headers['access-control-max-age'] ?? DEFAULT_PREFLIGHT_MAX_AGE_S)
    preflightCache.set(key, performance.now() + Math.min(maxAge, 7200) * 1000)
  }

  const recordingFetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init.method ?? 'GET').toUpperCase()
    const sdkHeaders = Object.fromEntries(new Headers(init.headers ?? {}).entries())
    const body = init.body === undefined || init.body === null ? undefined : String(init.body)
    if (origin && !isSimpleRequest(method, sdkHeaders)) {
      await preflight(url, method, sdkHeaders, init.signal)
    }
    const headers = {
      ...sdkHeaders,
      'accept-encoding': BROWSER_ACCEPT_ENCODING,
      ...(origin ? { origin } : {})
    }
    const { response, decoded } = await send(url, method, headers, body, init.signal, {})
    const nullBody = [101, 204, 205, 304].includes(response.status)

    return new Response(nullBody ? null : decoded, {
      status: response.status,
      statusText: response.statusText,
      headers: Object.entries(response.headers).flatMap(([key, value]) =>
        key === 'content-encoding' || key === 'content-length'
          ? []
          : Array.isArray(value)
            ? value.map((item) => [key, item])
            : [[key, String(value)]]
      )
    })
  }

  globalThis.fetch = recordingFetch

  return {
    records,
    setPhase(phase) {
      state.phase = phase
    },
    now: () => performance.now() - t0,
    close() {
      agents['http:'].destroy()
      agents['https:'].destroy()
    }
  }
}
