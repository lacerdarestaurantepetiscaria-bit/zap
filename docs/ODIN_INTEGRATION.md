# Integração com o ODIN — contrato e guia

**Estado: preparado, não conectado.** Nenhuma funcionalidade deste sistema
depende do ODIN. Este documento descreve o contrato já implementado para que a
ligação futura seja configuração, não reescrita.

- Base: `/api/v1/integration`
- Habilitação: definir `ODIN_API_TOKEN`. Sem ele, toda rota responde `401`.
- Formato: JSON, UTF-8. Datas em ISO 8601 com fuso.
- Dinheiro: **sempre inteiro em centavos** (`total_cents`), nunca decimal.

---

## 1. Autenticação

Token estático no cabeçalho, comparado com `ODIN_API_TOKEN`:

```http
GET /api/v1/integration/health
Authorization: Bearer <ODIN_API_TOKEN>
```

| Situação | Resposta |
|---|---|
| Token ausente ou incorreto | `401 unauthorized` |
| `ODIN_API_TOKEN` não configurado | `401 unauthorized` (rota inerte) |
| Token correto | `200` |

Esta superfície é montada **antes** do roteador de sessão, então ela não é
capturada pela autenticação de usuário — é máquina-a-máquina.

> Para produção, recomenda-se restringir por IP/mTLS na borda além do token.

---

## 2. Verificação

```http
GET /api/v1/integration/health
```

```json
{ "ok": true, "version": "v1", "app": "ODIN WhatsApp Sales Hub", "time": "2026-08-14T12:00:00.000Z" }
```

---

## 3. Identificadores e mapeamento

Cada entidade sincronizável carrega três campos:

| Campo | Origem | Uso |
|---|---|---|
| `id` | UUID gerado aqui | Chave estável deste sistema. Nunca muda. |
| `external_id` | Livre | Espaço para o identificador de um sistema terceiro. |
| `odin_id` | ODIN | Preenchido por `POST /mappings` quando o ODIN cria o par. |

O ODIN nunca precisa adivinhar correspondências: depois de mapear uma vez, ambos
os lados têm a chave do outro.

### `POST /mappings` — idempotente

```http
POST /api/v1/integration/mappings
Authorization: Bearer <token>
Idempotency-Key: 8f14e45f-ea11-4d2e-9a3b-1f0d0c2b7a55
Content-Type: application/json

{ "entity": "customer", "id": "0f9a…", "odinId": "ODIN-CLI-123" }
```

`entity` aceita `customer`, `order`, `product`.

```json
{ "ok": true, "entity": "customer", "id": "0f9a…", "odinId": "ODIN-CLI-123" }
```

**Reenvio com a mesma `Idempotency-Key` devolve a resposta original e não aplica
a operação de novo.** Isso permite reenviar em caso de timeout de rede sem risco
de sobrescrever um mapeamento já corrigido.

---

## 4. Leitura com paginação por cursor

Todas as listagens usam **cursor de timestamp**, não offset. Offset perde ou
duplica registros quando algo é alterado durante a paginação; o cursor não.

```http
GET /api/v1/integration/customers?since=2026-08-01T00:00:00.000Z&limit=100
```

```json
{
  "data": [ { "id": "…", "odinId": null, "name": "Carlos", "updatedAt": "2026-08-02T10:00:00.000Z" } ],
  "nextCursor": "2026-08-02T10:00:00.000Z"
}
```

Para continuar, repita a chamada passando `since=nextCursor`. Quando
`data` vier vazio, você está em dia. `limit` vai de 1 a 500 (padrão 100).

| Rota | Retorna |
|---|---|
| `GET /customers` | clientes, com `orders_count` e `lifetime_value_cents` |
| `GET /orders` | pedidos completos, incluindo status e totais |
| `GET /products` | catálogo, com preço em centavos e setor de produção |

> **Empresas** vêm embutidas no cliente (`company_id`). Uma rota dedicada
> `/companies` pode ser adicionada sem quebrar as demais — o versionamento em
> `/v1` existe para isso.

---

## 5. Outbox de eventos

Toda mudança relevante grava um evento em `integration_events` **desde já**,
antes mesmo de o ODIN existir. Isso evita uma lacuna histórica no dia da
conexão: o que aconteceu ontem continuará disponível amanhã.

```http
GET /api/v1/integration/events?status=PENDING&limit=100
```

```json
{
  "data": [
    {
      "id": "3b1c…",
      "topic": "order.created",
      "entity": "order",
      "entityId": "9a2f…",
      "payload": { "number": 1042, "totalCents": 6950, "status": "CONFIRMED" },
      "status": "PENDING",
      "createdAt": "2026-08-14T11:59:00.000Z"
    }
  ]
}
```

Após processar, confirme para não reprocessar:

```http
POST /api/v1/integration/events/ack
{ "ids": ["3b1c…", "7d40…"] }
```

### Tópicos emitidos hoje

| Tópico | Quando |
|---|---|
| `order.created` | pedido criado (qualquer origem) |
| `order.confirmed` | pedido confirmado |
| `order.status_changed` | mudança de status, com `from`/`to` |

O consumo é **at-least-once**: um evento pode chegar duas vezes se o `ack`
falhar. Trate o `id` do evento como chave de deduplicação do seu lado.

---

## 6. Escrita a partir do ODIN — o que falta decidir

As rotas de leitura e o mapeamento estão implementados. **Escrita vinda do ODIN
(`POST /customers`, `POST /orders`, `PATCH /orders/:id/status`, pagamentos,
entregas) ainda não existe** e depende de definições que só o ODIN pode dar:

| Assunto | Pergunta em aberto |
|---|---|
| Origem da verdade | Quem manda no preço e no estoque: ODIN ou este sistema? |
| Numeração | O número do pedido continua sendo gerado aqui? |
| Pagamento | O ODIN confirma pagamento, ou apenas espelha? |
| Entrega | Roteirização fica de que lado? |
| Conflito | Se os dois lados editarem o mesmo cliente, qual vence? |

O formato sugerido para quando isso for definido — já compatível com o schema
atual, e todo endpoint de escrita deve aceitar `Idempotency-Key`:

```http
POST /api/v1/integration/orders
Idempotency-Key: <uuid>

{
  "odinId": "ODIN-PED-9911",
  "customer": { "odinId": "ODIN-CLI-123", "phone": "5521999001001", "name": "Carlos Souza" },
  "items": [ { "productOdinId": "ODIN-PRD-77", "quantity": 2, "modifierOdinIds": ["ODIN-MOD-3"] } ],
  "paymentMethod": "PIX",
  "notes": "SEM CEBOLA"
}
```

Note que o payload **não envia preço**: o cálculo continuaria acontecendo aqui,
pelo motor de precificação, exatamente como acontece com a IA e com o atendente.
Aceitar preço de fora reabriria o buraco que o sistema fecha hoje.

---

## 7. Webhooks para o ODIN (futuro)

O outbox já sustenta a entrega ativa. Quando `ODIN_API_URL` for definido, um
worker poderá drenar `integration_events` e fazer `POST` com:

- `X-ODIN-Event-Id`: id do evento (chave de deduplicação)
- `X-ODIN-Signature`: HMAC-SHA256 do corpo bruto, com segredo compartilhado
- Retentativa com backoff exponencial; após o limite, `status = FAILED`

A verificação de assinatura no lado do ODIN deve usar o **corpo bruto**, como
este sistema já faz com o webhook da Meta.

---

## 8. Erros

| HTTP | `error` | Significado |
|---|---|---|
| 400 | `validation_error` | corpo inválido; `issues[]` aponta o campo |
| 401 | `unauthorized` | token ausente ou incorreto |
| 404 | `not_found` | recurso inexistente |
| 409 | `conflict` | violação de unicidade |
| 422 | `unprocessable` | regra de negócio recusou (ex.: produto indisponível) |
| 503 | `integration_disabled` | integração desligada por configuração |

```json
{ "error": "unprocessable", "message": "\"Coca-Cola\" está indisponível e não pode ser vendido." }
```

---

## 9. Versionamento

O prefixo `/v1` é parte do contrato. Regras:

- Campo novo em resposta: **não** quebra versão.
- Campo removido, renomeado ou com semântica alterada: exige `/v2`.
- `/v1` continua atendendo enquanto houver consumidor.

---

## 10. Checklist para ligar a integração

1. Gerar um token forte e definir `ODIN_API_TOKEN` nos dois lados.
2. Validar com `GET /health`.
3. Fazer a carga inicial: `GET /customers`, `/products`, `/orders` sem `since`,
   paginando por `nextCursor` até esvaziar.
4. Gravar os mapeamentos com `POST /mappings`.
5. Passar a consumir `GET /events?status=PENDING` em intervalo curto, com `ack`.
6. Só então decidir e implementar a escrita (seção 6).

Nenhum destes passos exige mudança no restante do sistema.
