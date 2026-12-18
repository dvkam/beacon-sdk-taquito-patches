import { MatrixRoom } from '../../src/matrix-client/models/MatrixRoom'
import { MatrixSyncRooms } from '../../src/matrix-client/models/api/MatrixSync'

const join = (eventId: string, sender: string) => ({
  type: 'm.room.member',
  event_id: eventId,
  sender,
  state_key: sender,
  content: { membership: 'join' }
})

const joinedRoom = (events: ReturnType<typeof join>[]): MatrixSyncRooms =>
  ({
    join: { '!room:relay': { state: { events }, timeline: { events: [] } } }
  }) as unknown as MatrixSyncRooms

const onlyRoom = (sync: MatrixSyncRooms): MatrixRoom => {
  const [room] = MatrixRoom.fromSync(sync)
  if (!room) {
    throw new Error('expected one room')
  }

  return room
}

describe('MatrixRoom members', () => {
  it('keeps the first occurrence of each member, in order, across a merge', () => {
    const previous = onlyRoom(
      joinedRoom([join('$1', '@a:relay'), join('$2', '@b:relay'), join('$3', '@a:relay')])
    )
    const next = onlyRoom(joinedRoom([join('$4', '@c:relay'), join('$5', '@b:relay')]))

    expect(previous.members).toEqual(['@a:relay', '@b:relay'])
    expect(MatrixRoom.merge(next, previous).members).toEqual(['@a:relay', '@b:relay', '@c:relay'])
  })

  it('does not treat an event id named after an Object.prototype member as a duplicate', () => {
    const room = onlyRoom(
      joinedRoom([join('constructor', '@a:relay'), join('toString', '@b:relay')])
    )

    expect(room.members).toEqual(['@a:relay', '@b:relay'])
  })
})
