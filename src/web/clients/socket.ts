/**
 * The browser uses the same WebSocket client as node: the base class only needs
 * the global `WebSocket`. A separate browser copy used to wrap every message in
 * `{ id, data }`, so one server handler saw two shapes, and it never got the
 * reconnect support. Keep one implementation. `SocketClient` stays as a public name.
 */
export { WebSocketClient as SocketClient, WebSocketClient as default } from '../../clients/websocket.js'
