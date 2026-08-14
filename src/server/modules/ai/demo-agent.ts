import { listSellableProducts, type CatalogProduct } from '../catalog/service.js';
import { executeTool, type ToolContext } from './tools.js';
import { formatCents } from '../../../shared/domain.js';

/**
 * Deterministic stand-in for the language model, used when no AI credentials are
 * configured.
 *
 * It is NOT a canned-response mock: it drives the exact same validated tool
 * executor as the real providers, so orders it creates are real rows, printing
 * fires for real, and the end-to-end flow in §44 is genuinely exercised without
 * any external credential. Only the natural-language understanding is scripted,
 * and every reply is labelled as demo mode.
 */

export interface DemoTurnResult {
  reply: string;
  toolCalls: { name: string; arguments: unknown; result: Record<string, unknown>; ok: boolean }[];
}

const CONFIRM_WORDS = [
  'confirmar', 'confirmo', 'confirma', 'pode ser', 'pode mandar', 'isso mesmo',
  'fechado', 'fechar pedido', 'sim', 'isso', 'ok', 'certo', 'manda',
];
const MENU_WORDS = ['cardapio', 'cardápio', 'menu', 'o que tem', 'opcoes', 'opções', 'catalogo', 'catálogo'];
const HUMAN_WORDS = ['atendente', 'humano', 'pessoa', 'falar com alguem', 'falar com alguém', 'gerente', 'reclamacao', 'reclamação'];
const REPEAT_WORDS = ['de ontem', 'mesmo de sempre', 'igual da ultima', 'igual da última', 'o de sempre', 'como sempre'];

function normalize(s: string): string {
  return s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
}

function containsAny(text: string, words: string[]): boolean {
  const n = normalize(text);
  return words.some((w) => n.includes(normalize(w)));
}

interface CartLine {
  product: CatalogProduct;
  quantity: number;
  note?: string;
  /** IDs das escolhas obrigatórias e adicionais detectados na frase. */
  optionIds: string[];
  optionNames: string[];
  /** Grupos obrigatórios que o cliente ainda não informou. */
  missingGroups: string[];
}

const NUMBER_WORDS: Record<string, number> = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, 'três': 3, quatro: 4, cinco: 5,
  seis: 6, sete: 7, oito: 8, nove: 9, dez: 10,
};

/**
 * Divide a mensagem em orações.
 *
 * "uma grande de carne assada e outra média de frango" descreve DOIS itens do
 * mesmo produto com variantes diferentes. Sem separar, as opções das duas se
 * misturariam e o cliente receberia o tamanho errado.
 */
function splitClauses(text: string): string[] {
  return text
    .split(/(?:\.|;|,| e | mais | também | tambem )+/i)
    .map((part) => part.trim())
    .filter((part) => part.length > 2);
}

/**
 * Monta o carrinho a partir das orações.
 *
 * Orações de continuação ("uma grande de carne assada", "outra média de frango",
 * "uma sem cebola") não repetem o nome do produto — elas se referem ao último
 * produto citado. Sem esse encadeamento, as opções e observações se perderiam.
 */
function extractCart(text: string, catalog: CatalogProduct[]): CartLine[] {
  const all: CartLine[] = [];
  let lastProduct: CatalogProduct | null = null;

  for (const clause of splitClauses(text)) {
    const direct = extractFromClause(clause, catalog);

    if (direct.length) {
      all.push(...direct);
      lastProduct = direct[direct.length - 1].product;
      continue;
    }

    if (!lastProduct) continue;

    // Continuação: aplica ao último produto mencionado.
    const normalized = normalize(clause);
    const { optionIds, optionNames, missingGroups } = matchOptions(lastProduct, normalized);
    const note = extractNoteFromClause(clause);

    if (optionIds.length) {
      all.push({
        product: lastProduct,
        quantity: clauseQuantity(normalized),
        note,
        optionIds,
        optionNames,
        missingGroups,
      });
    } else if (note) {
      // Só observação ("uma sem cebola"): anexa à última linha do produto.
      const target = [...all].reverse().find((l) => l.product.id === lastProduct!.id);
      if (target && !target.note) target.note = note;
    }
  }

  // Uma oração como "quero duas quentinhas" só anuncia o produto; as seguintes
  // o detalham. Quando o mesmo produto aparece com e sem opções, a ocorrência
  // sem opção era o anúncio e não vira item.
  const withOptions = new Set(all.filter((l) => l.optionIds.length).map((l) => l.product.id));
  const filtered = all.filter((l) => l.optionIds.length || !withOptions.has(l.product.id));

  return filtered.length ? filtered : all;
}

/** Quantidade escrita no início de uma oração de continuação. */
function clauseQuantity(normalized: string): number {
  const digit = normalized.match(/^\s*(\d+)\b/);
  if (digit) return Math.min(Math.max(Number(digit[1]), 1), 99);

  for (const [word, value] of Object.entries(NUMBER_WORDS)) {
    if (new RegExp(`^\\s*(?:outra|outro|mais)?\\s*${word}\\b`).test(normalized)) return value;
  }
  return 1;
}

/** Observação de uma oração de continuação, que não nomeia o produto. */
function extractNoteFromClause(clause: string): string | undefined {
  const match = clause.match(/\bsem\s+(\p{L}+)/iu);
  return match ? `SEM ${match[1].toUpperCase()}` : undefined;
}

function extractFromClause(text: string, catalog: CatalogProduct[]): CartLine[] {
  const n = normalize(text);
  const lines: CartLine[] = [];

  for (const product of catalog) {
    const name = normalize(product.name);
    const head = name.split(/\s+/)[0];
    if (!head || head.length < 3) continue;
    // Match the product's first significant word, tolerating plurals.
    const idx = n.indexOf(head);
    if (idx < 0) continue;

    // Look backwards for a quantity right before the mention.
    const before = n.slice(Math.max(0, idx - 20), idx);
    let quantity = 1;
    const digit = before.match(/(\d+)\s*[a-z]*\s*$/);
    if (digit) quantity = Number(digit[1]);
    else {
      for (const [word, value] of Object.entries(NUMBER_WORDS)) {
        if (new RegExp(`\\b${word}\\s*$`).test(before)) {
          quantity = value;
          break;
        }
      }
    }

    const note = extractNote(text, product);
    const { optionIds, optionNames, missingGroups } = matchOptions(product, n);
    lines.push({
      product,
      quantity: Math.min(Math.max(quantity, 1), 99),
      note,
      optionIds,
      optionNames,
      missingGroups,
    });
  }

  return lines;
}

/**
 * Observação operacional ("sem feijão", "sem cebola").
 *
 * Trabalha sobre o texto ORIGINAL, não sobre o normalizado: a via de produção
 * precisa mostrar "SEM FEIJÃO" com acento, do jeito que a cozinha lê.
 */
function extractNote(originalText: string, product: CatalogProduct): string | undefined {
  const head = normalize(product.name).split(/\s+/)[0];
  const index = normalize(originalText).indexOf(head);
  if (index < 0) return undefined;

  // Janela a partir da menção do produto, recortada no texto original.
  const window = originalText.slice(index, index + 80);
  const match = window.match(/\bsem\s+(\p{L}+)/iu);
  return match ? `SEM ${match[1].toUpperCase()}` : undefined;
}

/**
 * Casa as opções mencionadas na frase com as opções reais do produto.
 * O que não for encontrado em um grupo obrigatório vira pergunta — nunca é
 * escolhido por conta própria.
 */
function matchOptions(
  product: CatalogProduct,
  normalizedText: string,
): { optionIds: string[]; optionNames: string[]; missingGroups: string[] } {
  const optionIds: string[] = [];
  const optionNames: string[] = [];
  const missingGroups: string[] = [];

  const byGroup = new Map<string, CatalogProduct['modifiers']>();
  for (const m of product.modifiers) {
    const list = byGroup.get(m.groupKey) ?? [];
    list.push(m);
    byGroup.set(m.groupKey, list);
  }

  for (const [, options] of byGroup) {
    const required = options.some((o) => o.isRequired);
    const matched = options.filter((option) => {
      const name = normalize(option.name);
      if (name.length <= 2) {
        // Tamanhos P/M/G aparecem como palavra solta ("grande", "media") ou como
        // a própria letra. A letra precisa casar como PALAVRA INTEIRA: procurar
        // "m" por substring casaria dentro de "uma" e escolheria o tamanho errado.
        const aliases: Record<string, string[]> = {
          p: ['pequena', 'pequeno'],
          m: ['media', 'medio'],
          g: ['grande'],
        };
        const words = aliases[name] ?? [];
        if (words.some((word) => new RegExp(`\\b${word}\\b`).test(normalizedText))) return true;
        return new RegExp(`\\b${name}\\b`).test(normalizedText);
      }
      return normalizedText.includes(name);
    });

    if (matched.length) {
      // Grupo de escolha única: fica só a primeira correspondência.
      const chosen = options[0]?.kind === 'VARIANT' ? [matched[0]] : matched;
      for (const option of chosen) {
        optionIds.push(option.id);
        optionNames.push(option.name);
      }
    } else if (required) {
      missingGroups.push(options[0]?.groupName ?? 'opção');
    }
  }

  return { optionIds, optionNames, missingGroups };
}

function demoTag(body: string): string {
  return `${body}\n\n_(modo demonstração — IA simulada, sem provedor externo configurado)_`;
}

export async function runDemoAgent(
  message: string,
  ctx: ToolContext,
  history: { direction: string; body: string }[],
): Promise<DemoTurnResult> {
  const calls: DemoTurnResult['toolCalls'] = [];
  const record = async (name: string, args: unknown) => {
    const res = await executeTool(name, args, ctx);
    calls.push({ name, arguments: args, result: res.result, ok: res.ok });
    return res;
  };

  if (containsAny(message, HUMAN_WORDS)) {
    await record('transferir_para_humano', { motivo: 'Cliente solicitou atendimento humano.' });
    return {
      reply: demoTag('Claro! Já chamei um atendente da equipe para continuar com você por aqui. Um instante.'),
      toolCalls: calls,
    };
  }

  const catalog = await listSellableProducts();

  if (containsAny(message, MENU_WORDS)) {
    await record('consultar_cardapio', {});
    const list = catalog
      .slice(0, 12)
      .map((p) => `• ${p.name} — ${formatCents(p.priceCents)}`)
      .join('\n');
    return {
      reply: demoTag(`Hoje temos:\n\n${list}\n\nMe diz o que você quer e a quantidade que eu já preparo seu pedido.`),
      toolCalls: calls,
    };
  }

  if (containsAny(message, REPEAT_WORDS)) {
    const previous = await record('consultar_pedido_anterior', { limite: 1 });
    const orders = (previous.result.pedidos as any[]) ?? [];
    if (!orders.length) {
      return {
        reply: demoTag('Não encontrei um pedido anterior seu no sistema. Quer ver o cardápio para escolher?'),
        toolCalls: calls,
      };
    }
    const items = (orders[0].itens as any[]).map((i) => `${i.quantidade}x ${i.nome}`).join(', ');
    return {
      reply: demoTag(`Seu último pedido foi: ${items}. Quer repetir esse mesmo pedido? Responda "confirmar".`),
      toolCalls: calls,
    };
  }

  // Rebuild the pending cart from the recent inbound turns, so a confirmation in
  // this message can act on items mentioned a message or two earlier.
  const inboundHistory = history.filter((m) => m.direction === 'IN').slice(-4).map((m) => m.body);
  const cartSource = [...inboundHistory, message].join(' \n ');
  const cart = dedupe(extractCart(cartSource, catalog));

  const confirming = containsAny(message, CONFIRM_WORDS);

  if (confirming && cart.length) {
    const res = await record('criar_pedido', {
      itens: cart.map((l) => ({
        produto_id: l.product.id,
        quantidade: l.quantity,
        observacao: l.note,
        opcoes_ids: l.optionIds,
      })),
    });

    if (!res.ok) {
      return {
        reply: demoTag(
          'Tive um problema para registrar seu pedido agora e ele NÃO foi confirmado. Vou chamar um atendente para te ajudar.',
        ),
        toolCalls: calls,
      };
    }

    const number = res.result.numero_do_pedido;
    const total = res.result.total;
    const summary = cart
      .map((l) => `${l.quantity}x ${l.product.name}${l.note ? ` (${l.note})` : ''}`)
      .join('\n');

    return {
      reply: demoTag(
        `Pedido confirmado! ✅\n\nNúmero: #${number}\n${summary}\n\nTotal: ${total}\n\nJá enviei para a produção. Qualquer coisa é só chamar!`,
      ),
      toolCalls: calls,
    };
  }

  // Escolha obrigatória ausente vira pergunta — o servidor recusaria o pedido,
  // então perguntar é a única saída correta.
  const incomplete = cart.filter((l) => l.missingGroups.length);
  if (incomplete.length) {
    await record('consultar_cardapio', {});
    const perguntas = incomplete
      .map((l) => {
        const opcoes = l.missingGroups
          .map((group) => {
            const options = l.product.modifiers.filter((m) => (m.groupName ?? '') === group);
            return `${group} (${options.map((o) => o.name).join(', ')})`;
          })
          .join(' e ');
        return `• ${l.product.name}: falta escolher ${opcoes}`;
      })
      .join('\n');

    return {
      reply: demoTag(`Quase lá! Só preciso confirmar:\n\n${perguntas}\n\nMe diz e eu fecho o pedido.`),
      toolCalls: calls,
    };
  }

  if (cart.length) {
    await record('consultar_cardapio', {});
    let total = 0;
    const lines = cart.map((l) => {
      const extras = l.product.modifiers.filter((m) => l.optionIds.includes(m.id));
      const unit = l.product.priceCents + extras.reduce((acc, m) => acc + m.priceCents, 0);
      const lineTotal = unit * l.quantity;
      total += lineTotal;
      const detalhe = l.optionNames.length ? ` [${l.optionNames.join(', ')}]` : '';
      return `${l.quantity}x ${l.product.name}${detalhe}${l.note ? ` (${l.note})` : ''} — ${formatCents(lineTotal)}`;
    });

    return {
      reply: demoTag(
        `Perfeito! Anotei:\n\n${lines.join('\n')}\n\nTotal: ${formatCents(total)}\n\nPosso confirmar? Responda "confirmar" que eu registro o pedido.`,
      ),
      toolCalls: calls,
    };
  }

  const customer = await record('consultar_cliente', {});
  const firstName = String(customer.result.nome ?? 'tudo bem').split(' ')[0];
  return {
    reply: demoTag(
      `Olá, ${firstName}! Sou o atendimento do ${'estabelecimento'}. Posso te mostrar o cardápio ou anotar seu pedido direto — é só me dizer o que você quer.`,
    ),
    toolCalls: calls,
  };
}

function dedupe(lines: CartLine[]): CartLine[] {
  const map = new Map<string, CartLine>();
  for (const line of lines) {
    // A chave inclui as opções: duas quentinhas de tamanhos diferentes são
    // dois itens distintos, não uma repetição.
    const key = [line.product.id, [...line.optionIds].sort().join('|'), line.note ?? ''].join('#');
    const existing = map.get(key);
    // A later mention of the same product replaces the earlier one, which is what
    // "na verdade quero 3" should do.
    if (existing) {
      map.set(key, {
        ...line,
        note: line.note ?? existing.note,
        optionIds: line.optionIds.length ? line.optionIds : existing.optionIds,
        optionNames: line.optionNames.length ? line.optionNames : existing.optionNames,
      });
    }
    else map.set(key, line);
  }
  return [...map.values()];
}
