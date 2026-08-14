import type { Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { logger } from './logger.js';

export type RealtimeTopic =
  | 'conversation.updated'
  | 'message.created'
  | 'order.created'
  | 'order.updated'
  | 'print.queued'
  | 'print.updated'
  | 'dashboard.invalidate';

export interface RealtimeEvent {
  topic: RealtimeTopic;
  payload: Record<string, unknown>;
  at: string;
}

let wss: WebSocketServer | null = null;
const clients = new Set<WebSocket>();

export function attachRealtime(server: Server): void {
  wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (socket) => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => clients.delete(socket));
  });
  logger.info('websocket em /ws');
}

/** Fire-and-forget broadcast; the UI also polls, so a dropped frame is not fatal. */
export function publish(topic: RealtimeTopic, payload: Record<string, unknown> = {}): void {
  if (!clients.size) return;
  const frame = JSON.stringify({ topic, payload, at: new Date().toISOString() } satisfies RealtimeEvent);
  for (const socket of clients) {
    if (socket.readyState === socket.OPEN) {
      try {
        socket.send(frame);
      } catch {
        clients.delete(socket);
      }
    }
  }
}

export async function closeRealtime(): Promise<void> {
  for (const c of clients) c.terminate();
  clients.clear();
  await new Promise<void>((resolve) => (wss ? wss.close(() => resolve()) : resolve()));
  wss = null;
}
