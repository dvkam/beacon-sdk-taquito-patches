// A local stand-in for the Beacon Synapse relays (beacon-node-*.octez.io behind Cloudflare).
// It models the client-server endpoints the SDK uses, Synapse's /sync encoding (event shapes,
// unsigned data, device lists, per-room sections), the sync filter semantics the SDK could ask
// for, and the edge: brotli bodies, Cloudflare/Synapse header sets and CORS preflights.
// Shapes, header sets, brotli quality and latencies come from profile.json, calibrated against a
// live relay capture (scripts/wire-bench/run.mjs --relay live).
import http from 'node:http'
import zlib from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'

const readJson = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'))
const defaultProfile = readJson('./profile.json')
const accountData = readJson('./account-data.json')

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const randomText = (length, alphabet = ALPHABET) =>
  Array.from(randomBytes(length), (byte) => alphabet[byte % alphabet.length]).join('')
const fillPlaceholders = (value) =>
  value
    .replace(/\{random:(\d+)\}/g, (_match, length) => randomText(Number(length)))
    .replace(/\{hex:(\d+)\}/g, (_match, length) => randomText(Number(length), '0123456789abcdef'))

function matchesType(type, patterns) {
  return patterns.some((pattern) =>
    pattern.endsWith('*') ? type.startsWith(pattern.slice(0, -1)) : type === pattern
  )
}

/** Synapse EventFilter / RoomEventFilter matching for the fields the benchmark uses. */
function eventAllowed(event, filter) {
  if (!filter) {
    return true
  }
  if (filter.not_types && matchesType(event.type, filter.not_types)) {
    return false
  }
  if (filter.types && !matchesType(event.type, filter.types)) {
    return false
  }
  if (filter.not_senders?.includes(event.sender)) {
    return false
  }
  if (filter.senders && !filter.senders.includes(event.sender)) {
    return false
  }

  return true
}

function pickFields(event, fields) {
  if (!fields) {
    return event
  }
  const result = {}
  for (const field of fields) {
    const parts = field.split('.')
    let source = event
    let target = result
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]
      if (source === null || typeof source !== 'object' || !(part in source)) {
        break
      }
      if (index === parts.length - 1) {
        target[part] = source[part]
      } else {
        target[part] = target[part] ?? {}
        target = target[part]
        source = source[part]
      }
    }
  }

  return result
}

const localpart = (userId) => userId.slice(1).split(':')[0]

export async function startFakeRelay({ profile = defaultProfile } = {}) {
  const users = new Map()
  const tokens = new Map() // accessToken -> userId
  const expiredTokens = new Set()
  const rooms = new Map()
  const pendingSyncs = new Set()
  const stats = { requests: 0 }
  let stream = profile.streamStart

  const syncToken = (position) => profile.syncTokenFormat.replace('{s}', String(position))
  const parseSince = (since) => Number(/^s(\d+)/.exec(since ?? '')?.[1] ?? NaN)

  const getUser = (userId) => {
    let user = users.get(userId)
    if (!user) {
      user = { filters: [], waiters: new Set(), deviceChanges: [] }
      users.set(userId, user)
    }

    return user
  }

  const notify = (userIds) => {
    for (const userId of userIds) {
      const user = users.get(userId)
      for (const wake of user?.waiters ?? []) {
        wake()
      }
      user?.waiters.clear()
    }
  }

  const membership = (room, userId) =>
    room.state.get(`m.room.member\u0000${userId}`)?.content.membership

  const joinedMembers = (room) =>
    [...room.state.values()]
      .filter((event) => event.type === 'm.room.member' && event.content.membership === 'join')
      .map((event) => event.state_key)

  const addEvent = (room, { type, sender, content, stateKey, txn }) => {
    const event = {
      type,
      sender,
      content,
      origin_server_ts: Date.now(),
      event_id: `$${randomBytes(32).toString('base64url')}`,
      room_id: room.id,
      stream: ++stream,
      membershipBefore: new Map(
        [...room.state.values()]
          .filter((item) => item.type === 'm.room.member')
          .map((item) => [item.state_key, item.content.membership])
      )
    }
    if (stateKey !== undefined) {
      event.state_key = stateKey
      event.replaces = room.state.get(`${type}\u0000${stateKey}`)
      room.state.set(`${type}\u0000${stateKey}`, event)
    }
    if (txn) {
      event.txn = txn
    }
    room.events.push(event)
    if (type === 'm.room.member' && content.membership === 'join') {
      // Synapse reports device-list changes to users who newly share a room.
      const others = joinedMembers(room).filter((member) => member !== stateKey)
      getUser(stateKey).deviceChanges.push({ stream, users: [stateKey, ...others] })
      for (const other of others) {
        getUser(other).deviceChanges.push({ stream, users: [stateKey] })
      }
    }
    notify(
      [...room.state.values()]
        .filter((item) => item.type === 'm.room.member')
        .map((item) => item.state_key)
    )

    return event
  }

  // Client event format as Synapse serializes it for this viewer.
  const serialize = (event, viewer, fields, section) => {
    const unsigned = {}
    if (section === 'timeline') {
      // The viewer's membership at this event (MSC4115), as Synapse reports it.
      unsigned.membership =
        event.type === 'm.room.member' && event.state_key === viewer.userId
          ? event.content.membership
          : (event.membershipBefore.get(viewer.userId) ?? 'leave')
      if (event.replaces) {
        unsigned.prev_content = event.replaces.content
        unsigned.prev_sender = event.replaces.sender
        unsigned.replaces_state = event.replaces.event_id
      }
      if (event.txn?.token === viewer.token) {
        unsigned.transaction_id = event.txn.id
      }
    }
    const out = {
      content: event.content,
      event_id: event.event_id,
      origin_server_ts: event.origin_server_ts,
      sender: event.sender,
      ...(event.state_key === undefined ? {} : { state_key: event.state_key }),
      type: event.type,
      unsigned
    }

    return pickFields(out, fields)
  }

  const stripped = (event) => ({
    content: event.content,
    sender: event.sender,
    state_key: event.state_key,
    type: event.type
  })

  const resolveFilter = (user, raw) => {
    if (!raw) {
      return {}
    }
    if (raw.trim().startsWith('{')) {
      return JSON.parse(raw)
    }

    return user.filters[Number(raw)] ?? {}
  }

  const buildSync = (viewer, since, filter) => {
    const roomFilter = filter.room ?? {}
    const timelineFilter = roomFilter.timeline ?? {}
    const limit = timelineFilter.limit ?? 10
    const fields = filter.event_fields
    const initial = Number.isNaN(since)
    const user = getUser(viewer.userId)
    const join = {}
    const invite = {}

    for (const room of rooms.values()) {
      const own = membership(room, viewer.userId)
      const memberEvent = room.state.get(`m.room.member\u0000${viewer.userId}`)
      if (own === 'invite' && (initial || memberEvent.stream > since)) {
        const prejoin = [...room.state.values()]
          .filter((event) => profile.prejoinState.includes(event.type))
          .map(stripped)
        const inviter = room.state.get(`m.room.member\u0000${memberEvent.sender}`)
        if (inviter) {
          prejoin.push(stripped(inviter))
        }
        invite[room.id] = {
          invite_state: {
            events: [
              ...prejoin,
              pickFields({ ...serialize(memberEvent, viewer, undefined, 'state') }, fields)
            ]
          }
        }
        continue
      }
      if (own !== 'join') {
        continue
      }
      const newlyJoined = initial || memberEvent.stream > since
      const fresh = room.events.filter((event) => initial || event.stream > since)
      const candidates = (newlyJoined ? room.events : fresh).filter((event) =>
        eventAllowed(event, timelineFilter)
      )
      const timeline = candidates.slice(-limit)
      const limited = candidates.length > timeline.length
      let stateEvents = []
      if (newlyJoined || limited) {
        const inTimeline = new Set(
          timeline
            .filter((event) => event.state_key !== undefined)
            .map((event) => `${event.type}\u0000${event.state_key}`)
        )
        stateEvents = [...room.state.entries()]
          .filter(([key]) => !inTimeline.has(key))
          .map(([, event]) => event)
          .filter((event) => eventAllowed(event, roomFilter.state))
      }
      // Synapse leaves a room out when its filtered sections are empty.
      if (timeline.length === 0 && stateEvents.length === 0) {
        continue
      }
      join[room.id] = {
        timeline: {
          events: timeline.map((event) => serialize(event, viewer, fields, 'timeline')),
          prev_batch: syncToken(timeline[0]?.stream ?? stream),
          limited
        },
        state: { events: stateEvents.map((event) => serialize(event, viewer, fields, 'state')) },
        account_data: { events: [] },
        ephemeral: { events: [] },
        unread_notifications: {
          notification_count: room.events.filter(
            (event) => event.type === 'm.room.message' && event.sender !== viewer.userId
          ).length,
          highlight_count: 0
        },
        summary: {}
      }
    }

    const response = { next_batch: syncToken(stream) }
    if (initial) {
      const events = accountData.filter((event) => eventAllowed(event, filter.account_data))
      if (events.length > 0) {
        response.account_data = { events }
      }
    }
    const changed = initial
      ? []
      : [
          ...new Set(
            user.deviceChanges
              .filter((change) => change.stream > since)
              .flatMap((change) => change.users)
          )
        ]
    if (changed.length > 0) {
      response.device_lists = { changed }
    }
    response.device_one_time_keys_count = { signed_curve25519: 0 }
    response.device_unused_fallback_key_types = []
    const hasRooms = Object.keys(join).length > 0 || Object.keys(invite).length > 0
    if (hasRooms) {
      response.rooms = {
        ...(Object.keys(join).length > 0 ? { join } : {}),
        ...(Object.keys(invite).length > 0 ? { invite } : {})
      }
    }

    return { response, empty: !hasRooms && changed.length === 0 && !response.account_data }
  }

  const headerSet = (name) =>
    Object.fromEntries(profile.headers[name].map(([key, value]) => [key, fillPlaceholders(value)]))

  const reply = (res, status, body, set = 'matrix') => {
    let payload = Buffer.from(JSON.stringify(body))
    const headers = { date: new Date().toUTCString(), ...headerSet(set) }
    if (profile.compression === 'br') {
      payload = zlib.brotliCompressSync(payload, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: profile.brotliQuality }
      })
      headers['content-encoding'] = 'br'
    }
    // No Content-Length: the edge streams JSON with chunked transfer encoding.
    res.writeHead(status, headers)
    res.end(payload)
  }

  const readBody = (req) =>
    new Promise((resolve) => {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })

  const delay = (host, kind) => {
    const { rttMs, serverMs, slowerHostMs } = profile.latency
    const extra = host.startsWith('beacon-node-1.') ? 0 : slowerHostMs

    return new Promise((resolve) => setTimeout(resolve, rttMs + (serverMs[kind] ?? 0) + extra))
  }

  const handle = async (req, res) => {
    stats.requests++
    if (process.env.WIRE_BENCH_RELAY_LOG) {
      const started = Date.now()
      res.once('close', () => {
        const path = req.url.replace(/(since|access_token)=[^&]+/g, '$1=…')
        const state = res.writableFinished ? '' : ' (closed)'
        process.stderr.write(
          `relay ${new Date(started).toISOString()} +${Date.now() - started}ms ${req.method} ${path} -> ${res.statusCode}${state}\n`
        )
      })
    }
    const url = new URL(req.url, 'http://relay')
    const [, host, ...rest] = url.pathname.split('/')
    const path = `/${rest.join('/')}`

    if (req.method === 'OPTIONS') {
      await delay(host, 'preflight')
      res.writeHead(204, { date: new Date().toUTCString(), ...headerSet('preflight') })
      res.end()

      return
    }
    if (path === '/_synapse/client/beacon/info') {
      await delay(host, 'info')

      return reply(
        res,
        200,
        { region: 'EU', known_servers: profile.knownServers, timestamp: Date.now() / 1000 },
        'info'
      )
    }
    const api = /^\/_matrix\/client\/(r0|v3)(\/.*)$/.exec(path)
    if (!api) {
      return reply(res, 404, { errcode: 'M_UNRECOGNIZED', error: 'Unrecognized request' })
    }
    const endpoint = decodeURIComponent(api[2])
    const body = await readBody(req)
    const isSync = endpoint === '/sync' && req.method === 'GET'
    if (isSync) {
      // A drop must also cut a /sync that has not reached the long-poll wait yet.
      pendingSyncs.add(res)
      res.once('close', () => pendingSyncs.delete(res))
      await delay(host, 'sync')
      if (res.destroyed) {
        return
      }
    }

    if (endpoint === '/login' && req.method === 'POST') {
      await delay(host, 'login')
      const login = JSON.parse(body)
      const userId = `@${login.identifier.user}:${host}`
      const token = `syt_${Buffer.from(login.identifier.user).toString('base64url')}_${randomText(20)}_${randomText(6)}`
      getUser(userId)
      tokens.set(token, userId)

      return reply(res, 200, {
        user_id: userId,
        access_token: token,
        home_server: host,
        device_id: login.device_id
      })
    }

    const header = String(req.headers.authorization ?? '')
    const token = header.startsWith('Bearer ')
      ? header.slice(7)
      : (url.searchParams.get('access_token') ?? '')
    const userId = tokens.get(token)
    if (!userId) {
      await delay(host, 'error')

      return reply(
        res,
        401,
        expiredTokens.has(token)
          ? {
              errcode: 'M_UNKNOWN_TOKEN',
              error: 'Invalid access token passed.',
              soft_logout: false
            }
          : { errcode: 'M_MISSING_TOKEN', error: 'Missing access token' }
      )
    }
    const viewer = { userId, token }
    const user = getUser(userId)

    if (isSync) {
      const since = parseSince(url.searchParams.get('since'))
      const timeout = Number(url.searchParams.get('timeout') ?? 0)
      const filter = resolveFilter(user, url.searchParams.get('filter'))
      let result = buildSync(viewer, since, filter)
      const deadline = Date.now() + timeout
      // Synapse re-evaluates the filtered result on every wake-up and keeps waiting while empty.
      while (result.empty && !Number.isNaN(since) && Date.now() < deadline && !res.destroyed) {
        await new Promise((resolve) => {
          const timer = setTimeout(done, deadline - Date.now())
          function done() {
            clearTimeout(timer)
            user.waiters.delete(done)
            resolve()
          }
          user.waiters.add(done)
          res.once('close', done)
        })
        if (res.destroyed) {
          return
        }
        result = buildSync(viewer, since, filter)
      }

      return reply(res, 200, result.response)
    }
    const filterMatch = /^\/user\/([^/]+)\/filter(?:\/(\d+))?$/.exec(endpoint)
    if (filterMatch) {
      await delay(host, 'filter')
      if (req.method === 'POST') {
        user.filters.push(JSON.parse(body))

        return reply(res, 200, { filter_id: String(user.filters.length - 1) })
      }

      return reply(res, 200, user.filters[Number(filterMatch[2])] ?? {})
    }
    if (endpoint === '/createRoom' && req.method === 'POST') {
      await delay(host, 'createRoom')
      const request = JSON.parse(body)
      const room = {
        id: `!${randomText(18, ALPHABET.slice(0, 52))}:${host}`,
        events: [],
        state: new Map()
      }
      rooms.set(room.id, room)
      addEvent(room, {
        type: 'm.room.create',
        sender: userId,
        stateKey: '',
        content: { creator: userId, room_version: request.room_version ?? '10' }
      })
      addEvent(room, {
        type: 'm.room.member',
        sender: userId,
        stateKey: userId,
        content: { displayname: localpart(userId), membership: 'join' }
      })
      addEvent(room, {
        type: 'm.room.power_levels',
        sender: userId,
        stateKey: '',
        content: { ...structuredClone(profile.powerLevels), users: { [userId]: 100 } }
      })
      addEvent(room, {
        type: 'm.room.join_rules',
        sender: userId,
        stateKey: '',
        content: { join_rule: 'public' }
      })
      addEvent(room, {
        type: 'm.room.history_visibility',
        sender: userId,
        stateKey: '',
        content: { history_visibility: 'shared' }
      })
      for (const invitee of request.invite ?? []) {
        addEvent(room, {
          type: 'm.room.member',
          sender: userId,
          stateKey: invitee,
          content: {
            displayname: localpart(invitee),
            is_direct: Boolean(request.is_direct),
            membership: 'invite'
          }
        })
      }

      return reply(res, 200, { room_id: room.id })
    }
    const roomMatch = /^\/rooms\/([^/]+)\/(invite|join|send\/([^/]+)\/(.+))$/.exec(endpoint)
    if (roomMatch) {
      const room = rooms.get(roomMatch[1])
      if (!room) {
        await delay(host, 'error')

        return reply(res, 404, { errcode: 'M_NOT_FOUND', error: 'Unknown room' })
      }
      const content = body ? JSON.parse(body) : {}
      if (roomMatch[2] === 'invite') {
        await delay(host, 'invite')
        addEvent(room, {
          type: 'm.room.member',
          sender: userId,
          stateKey: content.user_id,
          content: { displayname: localpart(content.user_id), membership: 'invite' }
        })

        return reply(res, 200, {})
      }
      if (roomMatch[2] === 'join') {
        await delay(host, 'join')
        if (!['invite', 'join'].includes(membership(room, userId))) {
          return reply(res, 403, {
            errcode: 'M_FORBIDDEN',
            error: 'You are not invited to this room.'
          })
        }
        addEvent(room, {
          type: 'm.room.member',
          sender: userId,
          stateKey: userId,
          content: { avatar_url: null, displayname: localpart(userId), membership: 'join' }
        })

        return reply(res, 200, { room_id: room.id })
      }
      await delay(host, 'send')
      if (membership(room, userId) !== 'join') {
        return reply(res, 403, { errcode: 'M_FORBIDDEN', error: 'User not in room' })
      }
      const event = addEvent(room, {
        type: roomMatch[3],
        sender: userId,
        content,
        txn: { token, id: roomMatch[4] }
      })

      return reply(res, 200, { event_id: event.event_id })
    }

    return reply(res, 404, { errcode: 'M_UNRECOGNIZED', error: 'Unrecognized request' })
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500)
      }
      res.end(String(error))
    })
  })
  server.keepAliveTimeout = 120_000
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  return {
    url: `http://127.0.0.1:${port}`,
    stats,
    /** Cut every parked long-poll, as a network drop would. */
    dropSyncs() {
      const dropped = pendingSyncs.size
      for (const res of pendingSyncs) {
        res.socket?.destroy()
      }
      pendingSyncs.clear()

      return dropped
    },
    /** Expire every access token: the next authenticated call gets 401 M_UNKNOWN_TOKEN. */
    expireTokens() {
      for (const token of tokens.keys()) {
        expiredTokens.add(token)
      }
      tokens.clear()
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}
