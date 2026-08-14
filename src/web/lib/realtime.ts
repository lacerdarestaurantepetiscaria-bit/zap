import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';

/**
 * Invalida os caches do React Query quando o servidor avisa que algo mudou.
 *
 * As invalidações são AGRUPADAS numa janela curta. Uma única mensagem recebida
 * gera vários eventos (mensagem de entrada, resposta da IA, conversa atualizada,
 * pedido criado, impressão enfileirada); invalidar a cada evento disparava uma
 * rajada de requisições que batia no rate limit do servidor — e o 429 fazia a
 * interface continuar exibindo dados velhos, sem nenhum aviso.
 */
const FLUSH_DELAY_MS = 400;

export function useRealtime(): void {
  const queryClient = useQueryClient();

  useEffect(() => {
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let flush: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    let attempts = 0;

    const pending = new Set<string>();

    const scheduleFlush = () => {
      if (flush) return;
      flush = setTimeout(() => {
        flush = null;
        const keys = [...pending];
        pending.clear();
        for (const key of keys) void queryClient.invalidateQueries({ queryKey: [key] });
      }, FLUSH_DELAY_MS);
    };

    const mark = (...keys: string[]) => {
      for (const key of keys) pending.add(key);
      scheduleFlush();
    };

    const connect = () => {
      if (closed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      socket = new WebSocket(`${protocol}://${window.location.host}/ws`);

      socket.onopen = () => {
        attempts = 0;
      };

      socket.onmessage = (event) => {
        try {
          const frame = JSON.parse(event.data as string) as { topic: string };

          switch (frame.topic) {
            case 'message.created':
            case 'conversation.updated':
              mark('conversations', 'messages');
              break;
            case 'order.created':
            case 'order.updated':
              mark('orders', 'dashboard');
              break;
            case 'print.queued':
            case 'print.updated':
              mark('print-jobs');
              break;
            case 'dashboard.invalidate':
              mark('dashboard');
              break;
          }
        } catch {
          /* quadro malformado: ignora */
        }
      };

      socket.onclose = () => {
        if (closed) return;
        attempts += 1;
        const delay = Math.min(1000 * 2 ** attempts, 30_000);
        retry = setTimeout(connect, delay);
      };

      socket.onerror = () => socket?.close();
    };

    connect();

    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      if (flush) clearTimeout(flush);
      socket?.close();
    };
  }, [queryClient]);
}
