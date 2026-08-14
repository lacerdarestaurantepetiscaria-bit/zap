import { z } from 'zod';
import { getDb } from '../../db/client.js';
import { customers, quotes, quoteItems, opportunities } from '../../db/schema.js';
import { eq, sql } from 'drizzle-orm';
import { findProductsByTerm, listSellableProducts, type CatalogProduct } from '../catalog/service.js';
import { createOrder, listOrders, getOrder } from '../orders/service.js';
import { nextBestOffers } from '../intelligence/scoring.js';
import { setMode } from '../conversations/service.js';
import { formatCents } from '../../../shared/domain.js';
import { notFound } from '../../core/errors.js';

/**
 * The structured action surface exposed to the model.
 *
 * This module is the entire boundary between "the AI talking" and "the system
 * doing" (§14). Every tool validates its arguments with Zod and executes real
 * persistence; the model can never set a price, invent a product, or report an
 * order that does not exist — `criar_pedido` prices strictly from the catalog and
 * returns the real order number that the caller must quote back.
 */

export interface ToolContext {
  customerId: string;
  conversationId: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  schema: z.ZodTypeAny;
  /** JSON Schema mirror sent to the provider. */
  inputSchema: Record<string, unknown>;
  execute: (args: any, ctx: ToolContext) => Promise<Record<string, unknown>>;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });

export const TOOLS: ToolDefinition[] = [
  {
    name: 'consultar_cliente',
    description:
      'Consulta os dados cadastrais e o histórico comercial do cliente da conversa atual. Use antes de assumir qualquer informação sobre o cliente.',
    schema: z.object({}),
    inputSchema: obj({}),
    async execute(_args, ctx) {
      const db = getDb();
      const [c] = await db.select().from(customers).where(eq(customers.id, ctx.customerId)).limit(1);
      if (!c) throw notFound('Cliente não encontrado.');
      return {
        nome: c.name,
        telefone: c.phone,
        email: c.email,
        status: c.status,
        tags: c.tags,
        total_de_pedidos: c.ordersCount,
        valor_historico: formatCents(c.lifetimeValueCents),
        ultima_compra: c.lastOrderAt?.toISOString() ?? null,
        observacoes: c.notes || null,
        preferencias: c.preferences,
      };
    },
  },

  {
    name: 'consultar_cardapio',
    description:
      'Lista os produtos disponíveis para venda agora, com preços oficiais. Somente produtos retornados por esta função podem ser oferecidos ao cliente.',
    schema: z.object({}),
    inputSchema: obj({}),
    async execute() {
      const products = await listSellableProducts();
      return {
        total: products.length,
        produtos: products.map((p) => ({
          id: p.id,
          nome: p.name,
          categoria: p.categoryName,
          preco_base: formatCents(p.priceCents),
          preco_base_centavos: p.priceCents,
          tipo: p.kind === 'COMBO' ? 'combo' : 'simples',
          combo_contem: p.comboItems.map((c) => `${c.quantity}x ${c.name}`),
          escolhas_obrigatorias: groupOptions(p.modifiers, true),
          adicionais_opcionais: groupOptions(p.modifiers, false),
        })),
      };
    },
  },

  {
    name: 'consultar_produto',
    description:
      'Busca produtos disponíveis por nome ou descrição. Use para confirmar o preço e a disponibilidade antes de responder sobre um item.',
    schema: z.object({ termo: z.string().min(1) }),
    inputSchema: obj({ termo: str('Nome ou parte do nome do produto procurado.') }, ['termo']),
    async execute(args: { termo: string }) {
      const found = await findProductsByTerm(args.termo);
      if (!found.length) {
        return { encontrados: 0, aviso: 'Nenhum produto disponível corresponde a esse termo. Não ofereça este item.' };
      }
      return {
        encontrados: found.length,
        produtos: found.map((p) => ({
          id: p.id,
          nome: p.name,
          preco_base: formatCents(p.priceCents),
          preco_base_centavos: p.priceCents,
          descricao: p.description || null,
          tipo: p.kind === 'COMBO' ? 'combo' : 'simples',
          combo_contem: p.comboItems.map((c) => `${c.quantity}x ${c.name}`),
          escolhas_obrigatorias: groupOptions(p.modifiers, true),
          adicionais_opcionais: groupOptions(p.modifiers, false),
        })),
      };
    },
  },

  {
    name: 'consultar_pedido_anterior',
    description:
      'Retorna os pedidos anteriores do cliente com seus itens. Essencial para pedidos do tipo "o mesmo de ontem" ou "as duas iguais à última vez".',
    schema: z.object({ limite: z.number().int().min(1).max(10).optional() }),
    inputSchema: obj({ limite: num('Quantidade de pedidos a retornar (padrão 3).') }),
    async execute(args: { limite?: number }, ctx) {
      const orders = await listOrders({ customerId: ctx.customerId, limit: args.limite ?? 3 });
      const detailed = [];
      for (const o of orders) {
        const full = await getOrder(o.id);
        detailed.push({
          numero: full.number,
          data: full.createdAt.toISOString(),
          status: full.status,
          total: formatCents(full.totalCents),
          itens: full.items.map((i) => ({
            produto_id: i.productId,
            nome: i.name,
            quantidade: i.quantity,
            observacao: i.notes,
            adicionais: i.modifiers.map((m) => m.name),
          })),
        });
      }
      return { total: detailed.length, pedidos: detailed };
    },
  },

  {
    name: 'sugerir_produtos',
    description:
      'Retorna sugestões de upsell/cross-sell para este cliente, com o motivo de cada sugestão. Use no máximo uma sugestão por conversa e apenas quando fizer sentido.',
    schema: z.object({}),
    inputSchema: obj({}),
    async execute(_args, ctx) {
      const offers = await nextBestOffers(ctx.customerId, 3);
      return {
        sugestoes: offers.map((o) => ({
          produto_id: o.productId,
          nome: o.name,
          preco: formatCents(o.priceCents),
          motivo: o.reason,
          confianca: o.confidence,
        })),
      };
    },
  },

  {
    name: 'atualizar_cliente',
    description: 'Atualiza dados cadastrais do cliente (nome, e-mail, empresa, observações, preferências).',
    schema: z.object({
      nome: z.string().min(2).optional(),
      email: z.string().email().optional(),
      observacoes: z.string().optional(),
    }),
    inputSchema: obj({
      nome: str('Nome completo do cliente.'),
      email: str('E-mail do cliente.'),
      observacoes: str('Observações relevantes informadas pelo cliente.'),
    }),
    async execute(args: { nome?: string; email?: string; observacoes?: string }, ctx) {
      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (args.nome) patch.name = args.nome;
      if (args.email) patch.email = args.email;
      if (args.observacoes) patch.notes = args.observacoes;
      await getDb().update(customers).set(patch).where(eq(customers.id, ctx.customerId));
      return { ok: true, atualizado: Object.keys(args) };
    },
  },

  {
    name: 'criar_pedido',
    description:
      'Registra um pedido REAL no sistema. Use somente após o cliente confirmar explicitamente os itens. Os preços vêm do catálogo — você não define preços. Retorna o número real do pedido, que é o único número que você pode informar ao cliente.',
    schema: z.object({
      itens: z
        .array(
          z.object({
            produto_id: z.string().uuid(),
            quantidade: z.number().int().min(1).max(999),
            observacao: z.string().optional(),
            opcoes_ids: z.array(z.string().uuid()).optional(),
          }),
        )
        .min(1),
      forma_pagamento: z.string().optional(),
      endereco_entrega: z.string().optional(),
      observacoes: z.string().optional(),
    }),
    inputSchema: obj(
      {
        itens: {
          type: 'array',
          description: 'Itens confirmados pelo cliente.',
          items: obj(
            {
              produto_id: str('ID do produto obtido em consultar_cardapio ou consultar_produto.'),
              quantidade: num('Quantidade solicitada.'),
              observacao: str('Observação operacional do item, ex.: SEM CEBOLA.'),
              opcoes_ids: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'IDs das escolhas obrigatórias (tamanho, proteína) E dos adicionais. Toda escolha obrigatória precisa estar aqui.',
              },
            },
            ['produto_id', 'quantidade'],
          ),
        },
        forma_pagamento: str('Forma de pagamento informada pelo cliente.'),
        endereco_entrega: str('Endereço de entrega informado pelo cliente.'),
        observacoes: str('Observação geral do pedido.'),
      },
      ['itens'],
    ),
    async execute(
      args: {
        itens: { produto_id: string; quantidade: number; observacao?: string; opcoes_ids?: string[] }[];
        forma_pagamento?: string;
        endereco_entrega?: string;
        observacoes?: string;
      },
      ctx,
    ) {
      const order = await createOrder(
        {
          customerId: ctx.customerId,
          conversationId: ctx.conversationId,
          channel: 'WHATSAPP',
          status: 'CONFIRMED',
          paymentMethod: args.forma_pagamento ?? null,
          deliveryAddress: args.endereco_entrega ?? null,
          notes: args.observacoes ?? '',
          items: args.itens.map((i) => ({
            productId: i.produto_id,
            quantity: i.quantidade,
            notes: i.observacao ?? null,
            modifierIds: i.opcoes_ids ?? [],
          })),
          // The AI is structurally barred from overriding prices.
          allowPriceOverride: false,
        },
        { type: 'AI', label: 'Atendente IA' },
      );

      return {
        ok: true,
        numero_do_pedido: order.number,
        total: formatCents(order.totalCents),
        status: order.status,
        itens: order.items.map((i) => `${i.quantity}x ${i.name}`),
        instrucao:
          'O pedido foi realmente registrado. Informe ao cliente exatamente este número e este total, sem alterar nada.',
      };
    },
  },

  {
    name: 'criar_orcamento',
    description:
      'Cria um orçamento formal para o cliente (não é um pedido). Use quando o cliente pedir uma proposta ou cotação.',
    schema: z.object({
      itens: z
        .array(z.object({ produto_id: z.string().uuid(), quantidade: z.number().int().min(1) }))
        .min(1),
      validade_dias: z.number().int().min(1).max(90).optional(),
      observacoes: z.string().optional(),
    }),
    inputSchema: obj(
      {
        itens: {
          type: 'array',
          items: obj({ produto_id: str('ID do produto.'), quantidade: num('Quantidade.') }, [
            'produto_id',
            'quantidade',
          ]),
        },
        validade_dias: num('Validade do orçamento em dias (padrão 7).'),
        observacoes: str('Observações do orçamento.'),
      },
      ['itens'],
    ),
    async execute(
      args: { itens: { produto_id: string; quantidade: number }[]; validade_dias?: number; observacoes?: string },
      ctx,
    ) {
      const db = getDb();
      const catalog = await listSellableProducts();
      const byId = new Map(catalog.map((p) => [p.id, p]));

      let subtotal = 0;
      const resolved = args.itens.map((i) => {
        const p = byId.get(i.produto_id);
        if (!p) throw notFound(`Produto ${i.produto_id} não está disponível.`);
        const total = p.priceCents * i.quantidade;
        subtotal += total;
        return { product: p, quantity: i.quantidade, total };
      });

      const rows = await db.execute(
        sql`INSERT INTO counters (key, value) VALUES ('quote_number', 1)
            ON CONFLICT (key) DO UPDATE SET value = counters.value + 1 RETURNING value`,
      );
      const number = ((rows as unknown as { rows?: { value: number }[] }).rows ?? [])[0]?.value ?? 1;

      const [quote] = await db
        .insert(quotes)
        .values({
          number,
          customerId: ctx.customerId,
          status: 'SENT',
          subtotalCents: subtotal,
          totalCents: subtotal,
          notes: args.observacoes ?? '',
          sentAt: new Date(),
          validUntil: new Date(Date.now() + (args.validade_dias ?? 7) * 86_400_000),
        })
        .returning();

      for (const [index, r] of resolved.entries()) {
        await db.insert(quoteItems).values({
          quoteId: quote.id,
          productId: r.product.id,
          name: r.product.name,
          quantity: r.quantity,
          unitPriceCents: r.product.priceCents,
          totalCents: r.total,
          sortOrder: index,
        });
      }

      return {
        ok: true,
        numero_do_orcamento: number,
        total: formatCents(subtotal),
        validade: quote.validUntil?.toISOString() ?? null,
      };
    },
  },

  {
    name: 'criar_oportunidade',
    description:
      'Registra uma oportunidade comercial no pipeline quando houver intenção de compra relevante (ex.: pedido corporativo, volume, recorrência).',
    schema: z.object({
      titulo: z.string().min(3),
      valor_estimado: z.number().min(0).optional(),
      proxima_acao: z.string().optional(),
    }),
    inputSchema: obj(
      {
        titulo: str('Título da oportunidade.'),
        valor_estimado: num('Valor estimado em reais.'),
        proxima_acao: str('Próxima ação comercial recomendada.'),
      },
      ['titulo'],
    ),
    async execute(args: { titulo: string; valor_estimado?: number; proxima_acao?: string }, ctx) {
      const [opp] = await getDb()
        .insert(opportunities)
        .values({
          customerId: ctx.customerId,
          title: args.titulo,
          stageKey: 'NEW_LEAD',
          valueCents: Math.round((args.valor_estimado ?? 0) * 100),
          probability: 15,
          notes: args.proxima_acao ?? '',
        })
        .returning({ id: opportunities.id });
      return { ok: true, oportunidade_id: opp.id };
    },
  },

  {
    name: 'criar_followup',
    description: 'Agenda um follow-up comercial para a equipe humana retomar o contato.',
    schema: z.object({
      titulo: z.string().min(3),
      motivo: z.string().optional(),
      dias: z.number().int().min(0).max(90).optional(),
    }),
    inputSchema: obj(
      { titulo: str('O que precisa ser feito.'), motivo: str('Por quê.'), dias: num('Em quantos dias.') },
      ['titulo'],
    ),
    async execute(args: { titulo: string; motivo?: string; dias?: number }, ctx) {
      const { createFollowup } = await import('../followups/service.js');
      const id = await createFollowup({
        customerId: ctx.customerId,
        title: args.titulo,
        reason: args.motivo ?? '',
        dueAt: new Date(Date.now() + (args.dias ?? 1) * 86_400_000),
        createdByType: 'AI',
      });
      return { ok: true, followup_id: id };
    },
  },

  {
    name: 'transferir_para_humano',
    description:
      'Transfere a conversa para um atendente humano. Use quando o cliente pedir, quando houver reclamação séria, ou quando você não puder resolver com segurança.',
    schema: z.object({ motivo: z.string().min(3) }),
    inputSchema: obj({ motivo: str('Motivo da transferência.') }, ['motivo']),
    async execute(args: { motivo: string }, ctx) {
      await setMode(ctx.conversationId, 'HUMAN', { type: 'AI', label: 'Atendente IA' });
      const { createFollowup } = await import('../followups/service.js');
      await createFollowup({
        customerId: ctx.customerId,
        title: 'Atendimento transferido pela IA',
        reason: args.motivo,
        priority: 'HIGH',
        dueAt: new Date(),
        createdByType: 'AI',
      });
      return { ok: true, instrucao: 'Avise o cliente que um atendente humano vai continuar em instantes.' };
    },
  },
];

/**
 * Agrupa as opções por grupo para a IA enxergar o que é obrigatório perguntar.
 * Sem isto, ela tentaria criar uma "quentinha" sem tamanho e o servidor recusaria.
 */
function groupOptions(
  modifiers: CatalogProduct['modifiers'],
  required: boolean,
): { grupo: string; obrigatorio: boolean; escolha_unica: boolean; opcoes: { id: string; nome: string; preco_adicional: string }[] }[] {
  const groups = new Map<string, CatalogProduct['modifiers']>();
  for (const m of modifiers) {
    if (m.isRequired !== required) continue;
    const list = groups.get(m.groupKey) ?? [];
    list.push(m);
    groups.set(m.groupKey, list);
  }

  return [...groups.entries()].map(([key, options]) => ({
    grupo: options[0]?.groupName ?? key,
    obrigatorio: required,
    escolha_unica: options[0]?.kind === 'VARIANT',
    opcoes: options.map((o) => ({
      id: o.id,
      nome: o.name,
      preco_adicional: formatCents(o.priceCents),
    })),
  }));
}

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export interface ToolExecutionResult {
  ok: boolean;
  result: Record<string, unknown>;
  error?: string;
}

/**
 * Executes a tool the model asked for. Validation failures are returned to the
 * model as structured errors so it can correct itself rather than fabricating.
 */
export async function executeTool(
  name: string,
  rawArgs: unknown,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) {
    return { ok: false, result: { erro: `Função desconhecida: ${name}` }, error: 'unknown_tool' };
  }

  const parsed = tool.schema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      result: {
        erro: 'Argumentos inválidos.',
        detalhes: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      },
      error: 'validation_error',
    };
  }

  try {
    const result = await tool.execute(parsed.data, ctx);
    return { ok: true, result };
  } catch (err) {
    const message = (err as Error).message;
    return {
      ok: false,
      result: { erro: message, instrucao: 'A ação NÃO foi concluída. Não diga ao cliente que foi.' },
      error: message,
    };
  }
}
