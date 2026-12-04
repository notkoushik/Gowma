import { WebSocketServer } from "ws"
import type { WebSocket } from "ws"
import type { IncomingMessage } from "node:http"
import type { Server } from "node:http"
import { wsHub } from "./hub.ts"
import { getAuthUserFromHeader } from "../auth/authService.ts"
import type { JwtPayload } from "../auth/jwt.ts"

export function setupWebSocketServer(httpServer: Server) {
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => protocols.has("gomaa.v1") ? "gomaa.v1" : false,
  })

  httpServer.on("upgrade", (req, socket, head) => {
    if (req.url?.split("?")[0] !== "/ws") return
    // Browser WebSockets cannot set Authorization. Negotiate only the protocol name.
    const [protocol, token] = (req.headers["sec-websocket-protocol"] || "").split(",").map(s => s.trim())
    const auth = getAuthUserFromHeader(req.headers.authorization ?? (protocol === "gomaa.v1" && token ? `Bearer ${token}` : undefined))
    if (auth) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req, auth)
      })
    } else {
      socket.destroy()
    }
  })

  wss.on("connection", (ws: WebSocket, _req: IncomingMessage, auth: JwtPayload) => {
    wsHub.register(ws, auth)
    if (auth.exp) {
      const expires = setTimeout(() => ws.close(1008, "Session expired"), Math.max(0, auth.exp * 1000 - Date.now()))
      ws.once("close", () => clearTimeout(expires))
    }
  })

  const stopHeartbeat = wsHub.startHeartbeat()
  httpServer.once("close", stopHeartbeat)
  return wss
}
