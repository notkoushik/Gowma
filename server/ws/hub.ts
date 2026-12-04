import type { WebSocket } from "ws"
import type { ClientMessage, ServerMessage, ServerEventType } from "./types.ts"
import type { JwtPayload } from "../auth/jwt.ts"
import { canSubscribeTracking, canPublishTelemetry } from "../auth/authorization.ts"
import { prisma } from "../prisma.ts"

class WebSocketHub {
  private clients = new Map<WebSocket, Set<string>>()
  private identities = new Map<WebSocket, JwtPayload>()
  private channels = new Map<string, Set<WebSocket>>()
  private isAliveMap = new WeakMap<WebSocket, boolean>()

  register(ws: WebSocket, identity: JwtPayload) {
    this.clients.set(ws, new Set<string>())
    this.identities.set(ws, identity)
    this.isAliveMap.set(ws, true)

    ws.on("pong", () => {
      this.isAliveMap.set(ws, true)
    })

    // Process frames in order while a booking subscription is being authorized.
    let pending = Promise.resolve()
    ws.on("message", (raw) => {
      pending = pending.then(async () => {
        if (!this.identities.has(ws)) return
        await this.handleMessage(ws, JSON.parse(raw.toString("utf-8")))
      }).catch(() => this.send(ws, { event: "ERROR", data: { message: "Could not process realtime request" } }))
    })

    ws.on("close", () => {
      this.unregister(ws)
    })

    ws.on("error", () => {
      this.unregister(ws)
    })
  }

  unregister(ws: WebSocket) {
    const subs = this.clients.get(ws)
    if (subs) {
      for (const ch of subs) {
        const set = this.channels.get(ch)
        if (set) {
          set.delete(ws)
          if (set.size === 0) this.channels.delete(ch)
        }
      }
    }
    this.clients.delete(ws)
    this.identities.delete(ws)
  }

  async subscribe(ws: WebSocket, channel: string) {
    if (!channel || typeof channel !== "string") return
    const identity = this.identities.get(ws)
    if (!identity || !await this.canAccessChannel(identity, channel)) {
      this.send(ws, { event: "ERROR", data: { message: "Unauthorized channel" } })
      return
    }

    const clientSubs = this.clients.get(ws)
    if (!clientSubs) return
    clientSubs.add(channel)

    let chSet = this.channels.get(channel)
    if (!chSet) {
      chSet = new Set<WebSocket>()
      this.channels.set(channel, chSet)
    }
    chSet.add(ws)

    this.send(ws, {
      event: "SUBSCRIBED",
      channel,
      data: { channel, activeSubscribers: chSet.size },
    })
  }

  unsubscribe(ws: WebSocket, channel: string) {
    const clientSubs = this.clients.get(ws)
    if (clientSubs) clientSubs.delete(channel)

    const chSet = this.channels.get(channel)
    if (chSet) {
      chSet.delete(ws)
      if (chSet.size === 0) this.channels.delete(channel)
    }

    this.send(ws, {
      event: "UNSUBSCRIBED",
      channel,
      data: { channel },
    })
  }

  broadcastToChannel(channel: string, event: ServerEventType, data: any) {
    const chSet = this.channels.get(channel)
    if (!chSet || chSet.size === 0) return

    const payload = JSON.stringify({ event, channel, data })
    for (const ws of chSet) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload)
      }
    }
  }

  broadcastToAll(event: ServerEventType, data: any) {
    const payload = JSON.stringify({ event, data })
    for (const [ws] of this.clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload)
      }
    }
  }

  private async handleMessage(ws: WebSocket, msg: ClientMessage) {
    switch (msg.action) {
      case "PING":
        this.send(ws, { event: "PONG", data: { timestamp: Date.now() } })
        break

      case "SUBSCRIBE":
        if (msg.channel) await this.subscribe(ws, msg.channel)
        break

      case "UNSUBSCRIBE":
        if (msg.channel) this.unsubscribe(ws, msg.channel)
        break

      case "DRIVER_TELEMETRY":
        if (msg.channel && msg.payload && await this.canPublishTelemetry(ws, msg.channel, msg.payload)) {
          this.broadcastToChannel(msg.channel, "GPS_TICK", msg.payload)
        }
        break

      default:
        this.send(ws, {
          event: "ERROR",
          data: { message: `Unknown client action: ${(msg as any).action}` },
        })
    }
  }

  private bookingForChannel(channel: string) {
    return prisma.booking.findUnique({
      where: { id: channel.slice("channel:booking:".length) },
      select: { gosalaId: true, customerId: true, driverId: true },
    })
  }

  private async canAccessChannel(identity: JwtPayload, channel: string) {
    // Governance authority does not imply live GPS authority. Super Admin
    // connections cannot subscribe to realtime channels by default.
    if (identity.role === "super_admin") return false
    if (channel.startsWith("channel:booking:")) {
      const booking = await this.bookingForChannel(channel)
      return !!booking && canSubscribeTracking(identity, booking)
    }
    if (channel === "channel:animals") return true
    if (identity.role === "admin") return channel === "channel:admin"
    if (identity.role === "manager") {
      return identity.gosalaNames.some((name) => channel === `channel:gosala:${name}`)
    }
    if (identity.role === "driver") return channel === `channel:driver:${identity.name}`
    return false
  }

  private async canPublishTelemetry(ws: WebSocket, channel: string, payload: any) {
    const identity = this.identities.get(ws)
    if (identity?.role !== "driver" || !channel.startsWith("channel:booking:") || !this.clients.get(ws)?.has(channel)) return false
    if (!Number.isFinite(payload.lat) || !Number.isFinite(payload.lng) || Math.abs(payload.lat) > 90 || Math.abs(payload.lng) > 180) return false
    const booking = await this.bookingForChannel(channel)
    return !!booking && canPublishTelemetry(identity, booking)
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(msg))
    }
  }

  startHeartbeat(intervalMs = 25000) {
    const interval = setInterval(() => {
      for (const [ws] of this.clients) {
        if (!this.isAliveMap.get(ws)) {
          ws.terminate()
          this.unregister(ws)
          continue
        }
        this.isAliveMap.set(ws, false)
        ws.ping()
      }
    }, intervalMs)

    return () => clearInterval(interval)
  }

  getStats() {
    return {
      connectedClients: this.clients.size,
      activeChannels: this.channels.size,
      channelNames: Array.from(this.channels.keys()),
    }
  }
}

export const wsHub = new WebSocketHub()
