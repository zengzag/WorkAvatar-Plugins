/**
 * 对端同步传输层（纯 Node 实现，不依赖 ws/electron）：
 * - loginPeer：复用宿主远程访问网关的配对登录接口 POST /api/login，换取设备凭证 Cookie
 * - PeerWsClient：最小 RFC6455 客户端（TLS 自签证书不校验），通过网关 /api/ws 发
 *   plugin-host:invoke 帧调用主机日历插件的 peer-hub-* 通道
 */
import * as crypto from 'crypto'
import * as https from 'https'
import * as net from 'net'
import * as tls from 'tls'

export const PEER_USER_AGENT = 'WorkAvatar-CalendarSync/1.0'

export class PeerTransportError extends Error {
  constructor(public code: string, message: string) {
    super(message)
    this.name = 'PeerTransportError'
  }
}

export interface PeerEndpoint {
  /** TLS 连接用主机名/IP（IPv6 已去括号） */
  host: string
  port: number
  /** Host 头（含端口），需命中网关信任围栏 */
  hostHeader: string
}

export function parsePeerEndpoint(baseUrl: string): PeerEndpoint {
  let u: URL
  try {
    u = new URL(baseUrl)
  } catch {
    throw new PeerTransportError('NETWORK', 'invalid address')
  }
  const rawHost = u.hostname
  const host = rawHost.replace(/^\[|\]$/g, '')
  const port = Number(u.port || '47820')
  if (!host || !Number.isFinite(port)) throw new PeerTransportError('NETWORK', 'invalid address')
  return { host, port, hostHeader: `${rawHost}:${port}` }
}

function wrapNetError(err: any): PeerTransportError {
  if (err instanceof PeerTransportError) return err
  const code = String(err?.code || '')
  if (code === 'ETIMEDOUT') return new PeerTransportError('TIMEOUT', err?.message || 'timeout')
  return new PeerTransportError('NETWORK', `${code || 'NETWORK'}: ${err?.message || err}`)
}

/** 配对登录：成功后返回 `wa_web=<id>.<token>` 形式的 Cookie */
export function loginPeer(
  baseUrl: string,
  code: string,
  userAgent = PEER_USER_AGENT,
  timeoutMs = 15000,
): Promise<{ cookie: string; deviceName?: string }> {
  return new Promise((resolve, reject) => {
    let ep: PeerEndpoint
    try {
      ep = parsePeerEndpoint(baseUrl)
    } catch (err: any) {
      reject(wrapNetError(err))
      return
    }
    const body = JSON.stringify({ code })
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }
    const req = https.request({
      host: ep.host,
      port: ep.port,
      path: '/api/login',
      method: 'POST',
      rejectUnauthorized: false,
      ...(net.isIP(ep.host) ? {} : { servername: ep.host }),
      headers: {
        Host: ep.hostHeader,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': userAgent,
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      res.on('end', () => {
        done(() => {
          let json: any = null
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch { /* ignore */ }
          if (res.statusCode !== 200) {
            reject(new PeerTransportError('HTTP', `HTTP ${res.statusCode}`))
            return
          }
          if (!json?.success) {
            const err = String(json?.error || 'PAIR_FAILED')
            reject(new PeerTransportError(err, err))
            return
          }
          const raw = res.headers['set-cookie'] || []
          const list = Array.isArray(raw) ? raw : [raw]
          let cookie = ''
          for (const item of list) {
            const first = String(item).split(';')[0].trim()
            if (first.startsWith('wa_web=')) {
              cookie = first
              break
            }
          }
          if (!cookie) {
            reject(new PeerTransportError('PROTOCOL', 'missing device cookie'))
            return
          }
          resolve({ cookie, deviceName: json?.deviceName })
        })
      })
    })
    req.on('timeout', () => {
      req.destroy()
      done(() => reject(new PeerTransportError('TIMEOUT', 'login timeout')))
    })
    req.on('error', (err: any) => {
      done(() => reject(wrapNetError(err)))
    })
    req.end(body)
  })
}

interface PendingRequest {
  resolve: (value: any) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** 最小 WebSocket 客户端：仅支持文本帧 JSON RPC（req/res），自动回 ping */
export class PeerWsClient {
  private socket: tls.TLSSocket
  private buffer: Buffer = Buffer.alloc(0)
  private upgraded = false
  private fragments: Buffer[] = []
  private pending = new Map<string, PendingRequest>()
  private reqSeq = 0
  private closed = false
  private settled = false
  private connectResolve: ((client: PeerWsClient) => void) | null = null
  private connectReject: ((err: Error) => void) | null = null
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  hostName = ''

  private constructor(socket: tls.TLSSocket) {
    this.socket = socket
    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.on('error', (err: any) => this.handleClosed(wrapNetError(err)))
    socket.on('close', () => this.handleClosed(new PeerTransportError('NETWORK', 'connection closed')))
  }

  static connect(
    baseUrl: string,
    cookie: string,
    userAgent = PEER_USER_AGENT,
    timeoutMs = 15000,
  ): Promise<PeerWsClient> {
    let ep: PeerEndpoint
    try {
      ep = parsePeerEndpoint(baseUrl)
    } catch (err: any) {
      return Promise.reject(wrapNetError(err))
    }
    return new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: ep.host,
        port: ep.port,
        rejectUnauthorized: false,
        ...(net.isIP(ep.host) ? {} : { servername: ep.host }),
      })
      const client = new PeerWsClient(socket)
      client.connectResolve = resolve
      client.connectReject = reject
      client.connectTimer = setTimeout(() => {
        client.failConnect(new PeerTransportError('TIMEOUT', 'connect timeout'))
      }, timeoutMs)
      const key = crypto.randomBytes(16).toString('base64')
      socket.once('secureConnect', () => {
        const lines = [
          'GET /api/ws HTTP/1.1',
          `Host: ${ep.hostHeader}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          `Cookie: ${cookie}`,
          `User-Agent: ${userAgent}`,
          '', '',
        ]
        socket.write(lines.join('\r\n'))
      })
    })
  }

  private resolveConnect(): void {
    if (this.settled) return
    this.settled = true
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    this.connectResolve?.(this)
  }

  private failConnect(err: Error): void {
    if (this.settled) return
    this.settled = true
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    this.closed = true
    try { this.socket.destroy() } catch { /* ignore */ }
    this.connectReject?.(err)
  }

  private handleClosed(err: PeerTransportError): void {
    if (this.closed) return
    this.closed = true
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    if (!this.settled) {
      this.settled = true
      this.connectReject?.(err)
      return
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    if (!this.upgraded) {
      const idx = this.buffer.indexOf('\r\n\r\n')
      if (idx < 0) {
        if (this.buffer.length > 16384) this.failConnect(new PeerTransportError('PROTOCOL', 'bad handshake'))
        return
      }
      const head = this.buffer.slice(0, idx).toString('utf8')
      this.buffer = this.buffer.slice(idx + 4)
      const statusLine = head.split('\r\n')[0] || ''
      const m = /^HTTP\/1\.1\s+(\d{3})/.exec(statusLine)
      const status = m ? Number(m[1]) : 0
      if (status !== 101) {
        if (status === 401 || status === 403) this.failConnect(new PeerTransportError('AUTH', `HTTP ${status}`))
        else this.failConnect(new PeerTransportError('HTTP', `HTTP ${status}`))
        return
      }
      this.upgraded = true
    }
    this.parseFrames()
  }

  private parseFrames(): void {
    while (true) {
      if (this.buffer.length < 2) return
      const b0 = this.buffer[0]
      const b1 = this.buffer[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let offset = 2
      if (len === 126) {
        if (this.buffer.length < 4) return
        len = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (this.buffer.length < 10) return
        const hi = this.buffer.readUInt32BE(2)
        const lo = this.buffer.readUInt32BE(6)
        len = hi * 2 ** 32 + lo
        offset = 10
      }
      let maskKey: Buffer | null = null
      if (masked) {
        if (this.buffer.length < offset + 4) return
        maskKey = this.buffer.slice(offset, offset + 4)
        offset += 4
      }
      if (this.buffer.length < offset + len) return
      let payload = this.buffer.slice(offset, offset + len)
      this.buffer = this.buffer.slice(offset + len)
      if (maskKey) {
        const unmasked = Buffer.alloc(payload.length)
        for (let i = 0; i < payload.length; i++) unmasked[i] = payload[i] ^ maskKey[i % 4]
        payload = unmasked
      }
      if (opcode === 0x9) {
        this.sendFrame(0xA, payload)
        continue
      }
      if (opcode === 0xA) continue
      if (opcode === 0x8) {
        let code = 0
        if (payload.length >= 2) code = payload.readUInt16BE(0)
        const err = code === 4002
          ? new PeerTransportError('HOST_DISABLED', 'host unavailable')
          : new PeerTransportError('NETWORK', `closed ${code || ''}`.trim())
        this.handleClosed(err)
        try { this.socket.end() } catch { /* ignore */ }
        return
      }
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        if (opcode !== 0x0) this.fragments = []
        this.fragments.push(Buffer.from(payload))
        if (!fin) continue
        const data = Buffer.concat(this.fragments)
        this.fragments = []
        this.onMessage(data)
      }
    }
  }

  private onMessage(data: Buffer): void {
    let frame: any
    try {
      frame = JSON.parse(data.toString('utf8'))
    } catch {
      return
    }
    if (frame?.t === 'auth-ack') {
      if (frame.ok) {
        if (typeof frame.hostName === 'string') this.hostName = frame.hostName
        this.resolveConnect()
      } else {
        this.failConnect(new PeerTransportError(String(frame.error || 'AUTH'), String(frame.error || 'auth failed')))
      }
      return
    }
    if (frame?.t === 'res') {
      const key = String(frame.id)
      const p = this.pending.get(key)
      if (!p) return
      this.pending.delete(key)
      clearTimeout(p.timer)
      if (frame.ok) p.resolve(frame.data)
      else p.reject(new PeerTransportError('RPC', String(frame.error || 'remote error')))
    }
  }

  invoke<T = any>(channel: string, payload: unknown, timeoutMs = 60000): Promise<T> {
    if (this.closed) return Promise.reject(new PeerTransportError('NETWORK', 'connection closed'))
    const id = ++this.reqSeq
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id))
        reject(new PeerTransportError('TIMEOUT', 'request timeout'))
      }, timeoutMs)
      this.pending.set(String(id), { resolve, reject, timer })
      const msg = JSON.stringify({
        t: 'req',
        id,
        ch: 'plugin-host:invoke',
        args: [{ pluginId: 'calendar', channel, payload }],
      })
      this.sendFrame(0x1, Buffer.from(msg, 'utf8'))
    })
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    if (this.closed && opcode !== 0x8) return
    const len = payload.length
    const mask = crypto.randomBytes(4)
    let header: Buffer
    if (len < 126) {
      header = Buffer.alloc(6)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | len
      mask.copy(header, 2)
    } else if (len < 65536) {
      header = Buffer.alloc(8)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 126
      header.writeUInt16BE(len, 2)
      mask.copy(header, 4)
    } else {
      header = Buffer.alloc(14)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 127
      const hi = Math.floor(len / 2 ** 32)
      const lo = len >>> 0
      header.writeUInt32BE(hi, 2)
      header.writeUInt32BE(lo, 6)
      mask.copy(header, 10)
    }
    const masked = Buffer.alloc(len)
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4]
    try {
      this.socket.write(Buffer.concat([header, masked]))
    } catch (err: any) {
      this.handleClosed(wrapNetError(err))
    }
  }

  close(): void {
    if (!this.closed) {
      this.closed = true
      const err = new PeerTransportError('NETWORK', 'closed')
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(err)
      }
      this.pending.clear()
    }
    try { this.socket.end() } catch { /* ignore */ }
    try { this.socket.destroy() } catch { /* ignore */ }
  }
}
