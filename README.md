# ODIN WhatsApp Sales Hub

Plataforma de atendimento por WhatsApp com IA, CRM, vendas, marketing, pedidos e
impressão térmica — em uma única aplicação, com um único banco e um único
processo para operar.

O sistema funciona **100% independente do ODIN**. A integração futura já tem
contrato, endpoints e outbox de eventos preparados, mas nenhuma funcionalidade
depende dela.

---

## Início rápido

```bash
npm install
npm run setup
npm run dev
```

Acesse **http://localhost:5173** e entre com `admin@odin.local` / `odin1234`.

Não é preciso instalar PostgreSQL, configurar credenciais da Meta nem contratar
provedor de IA para começar: o `setup` prepara tudo e o sistema sobe em **modo
demonstração**, claramente identificado na interface.

---

## Por que instala sem configurar nada

O banco é **sempre PostgreSQL**, mas com dois drivers:

| `DATABASE_URL` | Driver | Uso |
|---|---|---|
| vazio | **PGlite** — PostgreSQL 17 embarcado, roda no próprio processo | desenvolvimento, demonstração, testes |
| `postgres://…` | **node-postgres** — servidor PostgreSQL real | produção |

Mesmo schema, mesmas migrations, mesmo dialeto SQL. Trocar de um para o outro é
mudar uma variável de ambiente — não há caminho de código diferente, então o que
você testa localmente é o que roda em produção.

---

## Arquitetura

Monólito modular. Um processo, um banco, um deploy.

```
src/
  shared/          tipos e regras compartilhados entre servidor e interface
  server/
    config/        leitura e validação do .env (falha no boot se algo faltar)
    core/          erros, log estruturado, auditoria, realtime (WebSocket)
    db/            schema Drizzle, cliente com os dois drivers, migrator
    modules/
      auth/        sessões em banco, scrypt, RBAC real
      conversations/  caixa de entrada, mensagens, handoff IA↔humano
      whatsapp/    webhook oficial (Cloud API) + orquestração de entrada
      media/       validação, armazenamento e leitura de mídias recebidas
      ai/          provider (Anthropic/OpenAI/demo), ferramentas, agente
      catalog/     cardápio, variantes, adicionais, combos, precificação
      orders/      pedidos, itens, status, histórico
      printing/    renderização do cupom, fila, roteamento por setor
      intelligence/ lead score, churn score, next best offer
      marketing/   segmentação dinâmica, campanhas, agendador
      followups/   próximas ações comerciais
      automations/ motor de regras extensível
      reports/     dashboard e relatórios
    routes/        API autenticada, ponte de impressão, API de integração
  web/             SPA React (Vite), páginas, componentes, tema claro/escuro
drizzle/           migrations SQL versionadas
scripts/           setup, migrate, seed, reset, smoke, e2e-server
tests/             suíte automatizada (Vitest + Supertest)
e2e/               testes de navegador (Playwright)
docs/              ODIN_INTEGRATION.md
```

**Tecnologias:** TypeScript, Node 20+, Express 5, Drizzle ORM, PostgreSQL/PGlite,
Zod, React 19, Vite 6, TanStack Query, Vitest, Supertest, Playwright.

---

## Comandos

| Comando | O que faz |
|---|---|
| `npm run setup` | cria `.env`, aplica migrations, popula dados iniciais |
| `npm run dev` | API + interface com recarga automática |
| `npm run build` | build de produção (interface + servidor) |
| `npm start` | executa o build de produção |
| `npm test` | suíte automatizada completa |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript nos dois projetos |
| `npm run smoke` | testa um servidor **em execução** de ponta a ponta |
| `npm run test:e2e` | testes de navegador (Playwright), sobe a app sozinho |
| `npm run db:migrate` | aplica migrations pendentes |
| `npm run db:seed` | popula dados iniciais |
| `npm run db:reset` | apaga o banco embarcado (recusa apagar PostgreSQL real) |

---

## Perfis de acesso

Criados pelo seed, todos com a senha `odin1234`:

| E-mail | Perfil | Pode |
|---|---|---|
| `admin@odin.local` | Administrador | tudo |
| `gerente@odin.local` | Gerente | operação, comercial, cardápio, descontos, cancelamentos, automações |
| `atendente@odin.local` | Atendente | atendimento, clientes, pedidos, impressão |
| `vendas@odin.local` | Vendas | atendente + pipeline, relatórios, reimpressão |
| `marketing@odin.local` | Marketing | campanhas, segmentos, clientes (leitura), relatórios |

As permissões são verificadas **no servidor, em todas as rotas**. Esconder botão
na interface não é controle de acesso — é só conforto visual.

### Senha inicial

A senha do seed só é aceita silenciosamente em **modo demonstração**. Com
`DEMO_MODE=false`, cada usuário nasce com troca obrigatória: até definir a nova
senha, toda a API responde `428` com `password_change_required` e a interface
mostra a tela de troca. Ao trocar, as outras sessões daquele usuário são
revogadas e a senha antiga deixa de autenticar.

---

## Modo demonstração

Sem credenciais externas o sistema entra em modo demonstração:

- **WhatsApp**: mensagens são gravadas e aparecem na caixa de entrada, mas nada
  sai para fora. O envio é marcado como simulado.
- **IA**: um agente determinístico responde. Ele **não** é um mock de respostas
  prontas — usa exatamente as mesmas ferramentas validadas do agente real, então
  pedidos criados no modo demo são pedidos de verdade no banco, com impressão de
  verdade. Só a interpretação de linguagem natural é simplificada, e toda
  resposta vem marcada como simulada.
- **Impressão**: impressoras `DEMO` renderizam o cupom real e concluem o job,
  permitindo validar 58 mm, 80 mm, vias de setor e reimpressão sem hardware.
- **Mídia**: arquivos de exemplo válidos são gerados localmente e passam pela
  mesma validação e armazenamento das mídias reais.

O estado de cada integração (WHATSAPP, IA, BANCO, TRANSCRIÇÃO, IMPRESSÃO, ODIN)
fica visível em **Configurações → Integrações**, com o que falta configurar em
cada uma. Nenhuma chave é exibida.

O aviso **MODO DEMONSTRAÇÃO** fica visível no topo, e os registros de exemplo
são marcados com `is_demo` — dados de demonstração nunca se misturam
silenciosamente com produção.

---

## WhatsApp Business (Cloud API)

1. Crie um app em <https://developers.facebook.com> e adicione o produto WhatsApp.
2. Preencha no `.env`:
   - `WHATSAPP_VERIFY_TOKEN` (você escolhe)
   - `WHATSAPP_ACCESS_TOKEN`
   - `WHATSAPP_PHONE_NUMBER_ID`
   - `WHATSAPP_APP_SECRET` (valida a assinatura do webhook)
3. Configure o webhook para `https://SEU_DOMINIO/webhooks/whatsapp` e assine o
   campo `messages`.

O webhook responde `200` imediatamente (exigência da Meta) e processa depois.
Reentregas são inofensivas: o `provider_id` da mensagem tem índice único, então
uma mensagem repetida não gera segunda resposta nem segundo pedido.

### Mídias recebidas

Imagem, áudio, vídeo, documento e figurinha são baixadas da Graph API,
validadas, armazenadas em `MEDIA_DIR` e exibidas na conversa. Em modo
demonstração o sistema **gera um arquivo real e válido** de cada tipo, para que
armazenamento e validação sejam exercitados de verdade e não só simulados.

Cada camada existe por causa de um ataque concreto:

| Risco | Defesa |
|---|---|
| Path traversal | o caminho gravado é sempre relativo e resolvido dentro de `MEDIA_DIR`; qualquer coisa que escape é recusada na leitura |
| MIME falsificado | o tipo é decidido pela **assinatura do arquivo**; para imagem e figurinha não há fallback para o MIME declarado |
| Executável disfarçado | assinaturas de executável (MZ, ELF, Mach-O, `.class`, `#!`) são rejeitadas antes de qualquer outra checagem |
| Arquivo gigante | limite por tipo, verificado no metadado, no `Content-Length` e no buffer real |
| Nome malicioso | sanitizado; o nome original nunca é usado como caminho |
| SSRF | só HTTPS, só hosts da Meta, porta padrão, IP literal recusado, redirecionamento recusado |
| Vazamento de token | o corpo de erro da Graph API nunca vai para o log |

Desligue com `WHATSAPP_MEDIA_DOWNLOAD=false` se não quiser armazenar mídia.

### Áudio e transcrição

Áudios são armazenados com duração e enviados para transcrição, que alimenta a
**mesma** IA que trata texto. Sem provedor configurado
(`TRANSCRIPTION_PROVIDER=none`), a conversa mostra
**TRANSCRIÇÃO NÃO CONFIGURADA**, o cliente recebe um pedido educado para
escrever, e o atendimento continua. A IA nunca recebe conteúdo inventado no lugar
do áudio.

```bash
TRANSCRIPTION_PROVIDER=openai
OPENAI_API_KEY=...
```

---

## Cardápio: variantes, adicionais e combos

- **Grupo obrigatório** (variante): exatamente uma escolha. Ex.: Tamanho P/M/G.
- **Grupo opcional** (adicionais): zero ou mais, com teto configurável.
- **Combo**: preço próprio, expande em componentes na hora do pedido.

O seed já traz o exemplo completo: **Quentinha** com Tamanho (P/M/G) e Proteína
(Carne Assada / Frango / Pernil) obrigatórios, adicionais Ovo, Batata e Farofa, e
o **Combo Almoço** (quentinha + bebida + sobremesa). Tudo montável pela interface,
em Cardápio → **Opções** / **Combo**.

### A regra crítica de preço

Existe **um único** lugar que calcula preço no sistema inteiro
(`src/server/modules/catalog/pricing.ts`):

```
(preço do produto + variantes obrigatórias + adicionais) × quantidade
```

Sempre em **centavos inteiros**. A IA, o atendente e o orçamento chamam esse
mesmo motor e nenhum deles envia valores — só identificadores. Um teste
automatizado inspeciona o schema de **todas** as ferramentas da IA e falha se
alguma passar a aceitar preço.

---

## Marketing: segmentação e campanhas agendadas

Segmentação combinável por AND, com 15 tipos de condição: novos, recorrentes,
VIP, inativos, corporativos, bairro, produto comprado, categoria comprada,
ticket médio, total gasto, frequência, dias sem comprar, aniversariantes, lead
score e churn score.

```
sem comprar há 14 dias  E  ticket médio > R$ 25  E  lead score > 60
```

Cada condição vira um fragmento SQL **parametrizado** — nada é concatenado. O
opt-in de marketing é aplicado por fora das condições e por isso não é
contornável pela combinação escolhida.

### Agendamento

Estados: `DRAFT → SCHEDULED → RUNNING → COMPLETED`, mais `PAUSED`, `CANCELLED` e
`FAILED`. Com fuso horário, limite de envios por minuto, teto de destinatários e
retry com backoff.

**Por que um restart não reenvia mensagem:** o público é materializado em
`campaign_recipients` antes do disparo, com índice único `(campanha, cliente)`;
cada linha é marcada como `SENDING` **antes** do envio. Um processo que morre no
meio reencontra as linhas já concluídas e continua de onde parou. Isso é
garantido pelo banco, não por variável em memória — e está coberto por teste que
simula a queda.

O agendador roda no próprio processo (`CAMPAIGN_SCHEDULER_ENABLED`), sem serviço
separado.

---

## IA

Configure **uma** das chaves:

```bash
ANTHROPIC_API_KEY=...     # padrão, modelo claude-opus-5
OPENAI_API_KEY=...        # alternativa
```

### A regra que sustenta tudo

A IA **conversa**; quem **executa** é o servidor, através de ferramentas
estruturadas e validadas (`src/server/modules/ai/tools.ts`).

- Preço vem sempre do catálogo. A IA não consegue definir preço — o campo nem
  chega ao serviço de pedidos.
- Só produtos ativos e disponíveis são retornados para a IA.
- `criar_pedido` grava no banco e devolve o **número real**; a instrução obriga a
  IA a repetir exatamente esse número.
- Se uma ferramenta falha, o retorno diz explicitamente que a ação **não** foi
  concluída, e a IA é instruída a não fingir sucesso.
- Toda chamada de ferramenta fica registrada em `ai_tool_calls` com argumentos,
  resultado e duração.

Isso é estrutural, não uma instrução no prompt: mesmo que o modelo alucine, não
existe caminho de código que crie um pedido com preço inventado.

---

## Impressão

- Vias: **cliente**, **produção** (por setor) e **entrega**.
- Setores: cozinha, chapa, bar, caixa, expedição. Cada produto declara o seu, e
  um pedido gera uma via por setor presente.
- Larguras: **58 mm** (32 colunas) e **80 mm** (48 colunas).
- A via de produção **omite preços** e destaca as observações em bloco:

```
  ********************************
  >> SEM CEBOLA <<
  ********************************
```

### Nunca duplicar

O índice único em `print_jobs.dedupe_key` é o que garante isso — não é uma
verificação "consulta e depois grava", que falharia sob concorrência. Duas
confirmações simultâneas do mesmo pedido não conseguem gerar duas vias.
Reimpressões são jobs próprios, marcados e auditados.

### Impressora física

O navegador não fala com impressora térmica diretamente. Cadastre a impressora
com transporte `BRIDGE`, defina `PRINT_BRIDGE_TOKEN` e rode um agente local que:

```
POST /api/print-bridge/claim          { station, limit }   → jobs com o texto pronto
POST /api/print-bridge/jobs/:id/ack   { ok, error? }       → confirma ou reporta falha
```

O `claim` usa `FOR UPDATE SKIP LOCKED`: duas pontes na mesma estação nunca
recebem o mesmo job. O agente recebe o cupom já renderizado — só precisa mandar
os bytes para a impressora.

---

## Fluxo completo (WhatsApp → impressão)

```
mensagem recebida
  → webhook valida assinatura e responde 200
  → cliente identificado ou criado no CRM
  → conversa aberta, mensagem gravada
  → scores recalculados, follow-ups pendentes encerrados
  → se a conversa está em modo IA: agente responde
  → cliente confirma
  → ferramenta estruturada cria o pedido (preços do catálogo)
  → CRM atualizado, dashboard atualizado
  → vias de impressão enfileiradas (cliente + um por setor)
  → Central de Impressão mostra o status
```

Esse caminho é coberto por teste automatizado
(`tests/e2e-whatsapp-to-print.test.ts`) e pelo smoke test.

---

## Produção

```bash
npm ci
npm run build
NODE_ENV=production npm start
```

Obrigatório em produção (a aplicação **recusa subir** sem):

- `DATABASE_URL` apontando para PostgreSQL real
- `SESSION_SECRET` com no mínimo 32 caracteres

Recomendado: `DEMO_MODE=false`, `WHATSAPP_APP_SECRET` configurado (sem ele o
webhook não pode ser validado e é rejeitado em produção), HTTPS na frente
(cookies de sessão usam `secure` quando `NODE_ENV=production`).

As migrations rodam automaticamente no boot.

### Docker

```bash
cp .env.example .env     # defina ao menos SESSION_SECRET
docker compose up --build
```

Sobe PostgreSQL 17 e a aplicação. A imagem é multi-stage, roda como usuário não
root e traz healthcheck.

> A composição foi validada com `docker compose config`, mas a **imagem não foi
> construída nem executada** — o ambiente de desenvolvimento usado não tem daemon
> Docker disponível. Ver `FINAL_REPORT_V2.md` §7.

---

## Integração futura com o ODIN

Preparada, **não** conectada. Nada aqui depende do ODIN.

- UUIDs em tudo, mais `external_id` e `odin_id` nas entidades sincronizáveis
- API versionada em `/api/v1/integration`, autenticada por `ODIN_API_TOKEN`
- Paginação por cursor de timestamp (`?since=…`) — retomada sem perder registros
- Outbox `integration_events` já sendo alimentado desde o primeiro pedido, para
  não haver lacuna histórica quando a integração existir
- `POST /mappings` idempotente via header `Idempotency-Key`

Sem `ODIN_API_TOKEN` a API responde `401` e o restante do sistema segue normal.

---

## Testes

```bash
npm test          # 133 testes automatizados
npm run smoke     # 16 verificações contra um servidor em execução
npm run test:e2e  # 20 specs no navegador (Playwright sobe a app sozinho)
```

Cobrem, entre outros: RBAC por perfil, guardas de preço e desconto, transições
de status, unicidade do número do pedido sob concorrência, deduplicação de
impressão, largura de papel, roteamento por setor, deduplicação de webhook,
handoff IA↔humano, consentimento de marketing, deduplicação de campanha,
idempotência da automação, guardas da IA, precificação de variantes/adicionais/
combos, validação de mídia (traversal, MIME falsificado, executável, tamanho,
SSRF), reenvio de campanha após restart, pedido por conversa em linguagem
natural, ataques adversariais contra a IA e troca obrigatória de senha.

Os testes de navegador rodam contra a aplicação de verdade, com banco isolado, e
incluem verificação de layout em **375, 390, 430, 768, 1024 e 1280 px** — o
critério é objetivo: a página nunca rola horizontalmente.

---

## Solução de problemas

| Sintoma | Causa provável |
|---|---|
| `Configuração inválida em .env` | variável obrigatória ausente — a mensagem diz qual |
| Recusa a subir em produção | falta `DATABASE_URL` ou `SESSION_SECRET` (mín. 32 caracteres) |
| IA responde "modo demonstração" | nenhuma chave de IA configurada — esperado |
| Webhook retorna 401 | assinatura inválida; confira `WHATSAPP_APP_SECRET` |
| Jobs de impressão ficam em "Aguardando" | impressora `BRIDGE` sem agente local rodando |
| `Migration … foi alterada depois de aplicada` | edite uma migration nova em vez da já aplicada |
| Porta 3000 ocupada | ajuste `PORT` no `.env` |

---

## Segurança

Sessões em banco com hash HMAC do token (vazamento do banco não gera sessão
utilizável), senhas com scrypt e comparação em tempo constante, RBAC no
servidor, validação Zod em toda entrada, rate limiting geral e específico no
login (que conta apenas tentativas falhas, para não trancar uma equipe atrás de
um único IP), Helmet com CSP em produção, assinatura do webhook verificada,
`Cache-Control: no-store` em toda a API, segredos redigidos no log, auditoria de
eventos sensíveis, revogação de sessões ao mudar perfil ou senha, troca de senha
obrigatória fora do modo demonstração, e a pilha de validação de mídia descrita
acima.

O que **não** está resolvido: a ponte de impressão e a API de integração usam
token estático. Em produção, restrinja também por IP ou mTLS na borda.
