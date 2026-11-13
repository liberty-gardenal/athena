// A small RFC 6455 WebSocket server endpoint: text frames, fragmentation, ping/pong and close.
// Enough for the relay; no extensions (no compression) are negotiated.
import { createHash } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const OP = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa }

/**
 * Completes the upgrade handshake on `socket` and returns a connection, or null after answering
 * with an error when the request is not a valid WebSocket upgrade.
 */
export function acceptWebSocket(req, socket, { maxMessageBytes = 256 * 1024 } = {}) {
  const key = req.headers['sec-websocket-key']
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase()
  if (
    upgrade !== 'websocket' ||
    typeof key !== 'string' ||
    req.headers['sec-websocket-version'] !== '13'
  ) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    return null
  }
  const accept = createHash('sha1')
    .update(key + GUID)
    .digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )
  socket.setNoDelay(true)
  return new Connection(socket, maxMessageBytes)
}

function frame(opcode, payload) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length])
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

class Connection {
  constructor(socket, maxMessageBytes) {
    this.socket = socket
    this.maxMessageBytes = maxMessageBytes
    this.buffer = Buffer.alloc(0)
    this.fragments = []
    this.fragmentBytes = 0
    this.open = true
    /** Last time the peer sent anything (a pong counts): a phone that vanished stops updating it. */
    this.lastSeen = Date.now()
    this.handlers = { message: [], close: [] }
    socket.on('data', (chunk) => this.receive(chunk))
    socket.on('close', () => this.finish())
    socket.on('error', () => this.finish())
  }

  on(event, handler) {
    this.handlers[event].push(handler)
  }

  send(text) {
    if (!this.open) return
    this.socket.write(frame(OP.text, Buffer.from(text, 'utf8')))
  }

  ping() {
    if (this.open) this.socket.write(frame(OP.ping, Buffer.alloc(0)))
  }

  close(code = 1000) {
    if (!this.open) return
    const payload = Buffer.alloc(2)
    payload.writeUInt16BE(code, 0)
    this.socket.write(frame(OP.close, payload))
    this.socket.end()
    this.finish()
  }

  finish() {
    if (!this.open) return
    this.open = false
    this.socket.destroy()
    for (const handler of this.handlers.close) handler()
  }

  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (this.open) {
      if (this.buffer.length < 2) return
      const first = this.buffer[0]
      const second = this.buffer[1]
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.buffer.length < 4) return
        length = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.buffer.length < 10) return
        const big = this.buffer.readBigUInt64BE(2)
        if (big > BigInt(this.maxMessageBytes)) return this.close(1009)
        length = Number(big)
        offset = 10
      }
      // Clients must mask every frame (RFC 6455 §5.1).
      if (!masked) return this.close(1002)
      if (length > this.maxMessageBytes) return this.close(1009)
      if (this.buffer.length < offset + 4 + length) return
      const mask = this.buffer.subarray(offset, offset + 4)
      const payload = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + length))
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
      this.buffer = this.buffer.subarray(offset + 4 + length)
      this.handleFrame(fin, opcode, payload)
    }
  }

  handleFrame(fin, opcode, payload) {
    this.lastSeen = Date.now()
    if (opcode === OP.close) return this.close(1000)
    if (opcode === OP.ping) return this.socket.write(frame(OP.pong, payload))
    if (opcode === OP.pong) return
    if (opcode === OP.binary) return this.close(1003)
    if (opcode !== OP.text && opcode !== OP.continuation) return this.close(1002)
    this.fragments.push(payload)
    this.fragmentBytes += payload.length
    if (this.fragmentBytes > this.maxMessageBytes) return this.close(1009)
    if (!fin) return
    const text = Buffer.concat(this.fragments).toString('utf8')
    this.fragments = []
    this.fragmentBytes = 0
    for (const handler of this.handlers.message) handler(text)
  }
}
