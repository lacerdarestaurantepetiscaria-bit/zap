import { eq } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { aiToolCalls, customers } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { formatCents } from '../../../shared/domain.js';
import { getMessages } from '../conversations/service.js';
import { listSellableProducts } from '../catalog/service.js';
import { createProvider, resolveProviderName } from './provider.js';
import { executeTool, type ToolContext } from './tools.js';
import { runDemoAgent } from './demo-agent.js';

export interface AgentReply {
  text: string;
  provider: string;
  model: string | null;
  toolCallCount: number;
  demo: boolean;
}

const SYSTEM_PROMPT = `Você é a atendente comercial do estabelecimento, atendendo clientes pelo WhatsApp.

Como você fala:
- Português brasileiro natural, caloroso e direto. Nada de menu numerado ou linguagem robótica.
- Mensagens curtas, como uma pessoa real digitando no WhatsApp.
- Nunca use jargão interno, IDs técnicos ou nomes de funções na conversa.

Regras inegociáveis:
- Você NUNCA inventa preço, produto, disponibilidade, prazo, desconto, endereço ou número de pedido.
- Todo preço e todo produto vêm de consultar_cardapio ou consultar_produto. Se não veio de lá, não existe.
- Você só pode dizer que um pedido foi realizado DEPOIS que criar_pedido retornar sucesso, e deve usar exatamente o número e o total retornados.
- Se uma função falhar, diga honestamente que não conseguiu concluir e ofereça ajuda humana. Nunca finja que deu certo.
- Só chame criar_pedido quando o cliente tiver confirmado claramente os itens. Na dúvida, pergunte.
- Anotações operacionais do cliente (ex.: "sem cebola") devem ir no campo observacao do item correspondente.

Você pode consultar o histórico do cliente para entender pedidos como "quero duas iguais às de ontem, mas uma sem feijão".
Sugira produtos complementares no máximo uma vez por conversa, e só quando fizer sentido.`;

/** Compact, relevant context for the model — never the whole database (§15). */
async function buildContext(customerId: string): Promise<string> {
  const db = getDb();
  const [customer] = await db.select().from(customers).where(eq(customers.id, customerId)).limit(1);
  const catalog = await listSellableProducts();

  const lines: string[] = [];
  if (customer) {
    lines.push(
      `Cliente: ${customer.name} | telefone ${customer.phone} | status ${customer.status} | ` +
        `${customer.ordersCount} pedidos | histórico ${formatCents(customer.lifetimeValueCents)}` +
        (customer.lastOrderAt ? ` | última compra ${customer.lastOrderAt.toLocaleDateString('pt-BR')}` : '') +
        (customer.notes ? ` | observações: ${customer.notes}` : ''),
    );
  }

  // A compact price list up front avoids a guaranteed extra tool round-trip while
  // still leaving the tools authoritative.
  lines.push(
    `Catálogo disponível agora (${catalog.length} itens): ` +
      catalog.slice(0, 40).map((p) => `${p.name} ${formatCents(p.priceCents)}`).join(' | '),
  );

  return lines.join('\n');
}

export async function generateReply(
  message: string,
  ctx: ToolContext,
): Promise<AgentReply> {
  const providerName = resolveProviderName();
  const recent = await getMessages(ctx.conversationId, 12);

  if (providerName === 'demo') {
    const result = await runDemoAgent(message, ctx, recent);
    for (const call of result.toolCalls) {
      await persistToolCall(ctx, call.name, call.arguments, call.result, call.ok, 'demo', null, 0);
    }
    return {
      text: result.reply,
      provider: 'demo',
      model: null,
      toolCallCount: result.toolCalls.length,
      demo: true,
    };
  }

  const provider = createProvider();
  if (!provider) {
    // resolveProviderName said non-demo but construction failed — fail safe.
    return { text: fallbackText(), provider: 'demo', model: null, toolCallCount: 0, demo: true };
  }

  const context = await buildContext(ctx.customerId);
  const history = recent
    .filter((m) => m.kind !== 'system')
    .slice(-10)
    .map((m) => ({ role: (m.direction === 'IN' ? 'user' : 'assistant') as 'user' | 'assistant', body: m.body }))
    .filter((m) => m.body.trim().length > 0)
    .map((m) => ({ role: m.role, content: m.body }));

  let toolCallCount = 0;

  try {
    let turn = await provider.start({
      system: `${SYSTEM_PROMPT}\n\n--- Contexto atual ---\n${context}`,
      history,
      userMessage: message,
    });

    let rounds = 0;
    while (!turn.done && turn.toolCalls.length && rounds < env.AI_MAX_TOOL_ROUNDS) {
      rounds += 1;
      const results: { id: string; name: string; output: unknown }[] = [];

      for (const call of turn.toolCalls) {
        const startedAt = Date.now();
        const res = await executeTool(call.name, call.arguments, ctx);
        toolCallCount += 1;
        await persistToolCall(
          ctx,
          call.name,
          call.arguments,
          res.result,
          res.ok,
          provider.name,
          provider.model,
          Date.now() - startedAt,
        );
        results.push({ id: call.id, name: call.name, output: res.result });
      }

      turn = await provider.continueWithToolResults(results);
    }

    if (turn.refused) {
      return {
        text: 'Desculpe, não consigo ajudar com isso por aqui. Vou pedir para um atendente falar com você.',
        provider: provider.name,
        model: provider.model,
        toolCallCount,
        demo: false,
      };
    }

    const text = turn.text || 'Certo! Registrei sua mensagem, já te retorno.';
    return { text, provider: provider.name, model: provider.model, toolCallCount, demo: false };
  } catch (err) {
    logger.error({ err: (err as Error).message, provider: provider.name }, 'falha na geração de resposta da IA');
    // Never leave the customer without an answer, and never claim an action.
    return {
      text: fallbackText(),
      provider: provider.name,
      model: provider.model,
      toolCallCount,
      demo: false,
    };
  }
}

function fallbackText(): string {
  return 'Recebi sua mensagem! Estou com uma instabilidade no atendimento automático agora — já avisei a equipe e um atendente vai te responder em instantes.';
}

async function persistToolCall(
  ctx: ToolContext,
  toolName: string,
  args: unknown,
  result: Record<string, unknown>,
  ok: boolean,
  provider: string,
  model: string | null,
  durationMs: number,
): Promise<void> {
  try {
    await getDb().insert(aiToolCalls).values({
      conversationId: ctx.conversationId,
      customerId: ctx.customerId,
      toolName,
      arguments: (args ?? {}) as Record<string, unknown>,
      result,
      ok,
      error: ok ? null : String(result.erro ?? 'erro'),
      provider,
      model,
      durationMs,
    });
  } catch (err) {
    logger.warn({ err: (err as Error).message, toolName }, 'falha ao registrar chamada de ferramenta da IA');
  }
}
