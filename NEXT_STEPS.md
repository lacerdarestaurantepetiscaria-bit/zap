# NEXT_STEPS.md — evolução do produto

Este arquivo contém **apenas melhorias futuras e recursos opcionais**.
Pendências e limitações do que já foi entregue estão no `FINAL_REPORT_V2.md`
(seção 7) — nada quebrado foi empurrado para cá.

Itens que estavam nesta lista na v1 e **já foram implementados** saíram daqui:
transcrição de áudio, agendamento efetivo de campanhas, combos/variantes/adicionais
com interface, testes de navegador (Playwright), verificação responsiva e troca
obrigatória de senha.

---

## Primeiros passos ao colocar em produção

Não são melhorias, são a sequência natural de ativação:

1. Configure `DATABASE_URL` e `SESSION_SECRET`, rode `npm run db:migrate` e
   `npm run smoke` contra o ambiente real.
2. Onboarding na Meta, configure o webhook, envie uma mensagem de teste.
3. Adicione a chave de IA e acompanhe as primeiras conversas com um humano por
   perto antes de deixar a IA sozinha.
4. Cadastre as impressoras reais e rode o agente de ponte.
5. Desative `DEMO_MODE` — a troca de senha passa a ser exigida no primeiro acesso
   de cada usuário.

---

## Lacunas conhecidas do que foi entregue

Pequenas, e por isso ficam no topo da fila:

- **Envio de mídia pelo atendente.** O backend já envia imagem, áudio e
  documento; falta o seletor de arquivo na caixa de entrada.
- **Métricas de entregue/lido por campanha.** As colunas e o webhook de status
  existem; falta agregar por campanha na tela de Marketing.
- **Editar itens de um pedido já criado.** Hoje dá para avançar status, imprimir
  e cancelar, mas não alterar itens.

---

## Evolução do produto

### Atendimento

- **Respostas rápidas** (macros) e atalhos de teclado para o atendente.
- **Notas internas** na conversa, visíveis só para a equipe.
- **Distribuição automática** de conversas entre atendentes por carga.
- **Indicador de digitação** e confirmação de leitura na interface.

### Inteligência comercial

- **Aprender pesos do score** a partir do histórico real em vez de constantes
  escolhidas. Os motivos explicáveis devem ser mantidos — é o que dá confiança
  ao time comercial.
- **Previsão de recompra** por cliente (data provável do próximo pedido) para
  antecipar a abordagem em vez de reagir ao churn.
- **Teste A/B de abordagens** de recuperação, medindo qual mensagem converte.
- **Análise de sentimento** por conversa, alimentando priorização da fila.

### Pedidos e operação

- **Painel de cozinha (KDS)** em tela cheia, com tempo decorrido por pedido.
- **Roteirização de entrega** e status do entregador.
- **Estoque**, com bloqueio automático do item no cardápio ao zerar.
- **Fiscal** (NFC-e/SAT) conforme a operação exigir.
- **Pagamento no link** (PIX/cartão) enviado pela própria conversa.

### Marketing

- **Fluxos multi-etapa** (sequência de mensagens com condição de parada).
- **Janela de 24h da Meta** tratada explicitamente, escolhendo template quando a
  janela estiver fechada.
- **Atribuição de receita** por campanha, ligando o pedido à mensagem que o gerou.
- **Segmentos salvos** reutilizáveis entre campanhas (as condições já são
  serializáveis; falta persistir como entidade nomeada).

### Interface

- **Aplicativo móvel** ou PWA instalável para o atendente em movimento.
- **Personalização de colunas** e visões salvas nas listagens.
- **Acessibilidade**: auditoria completa de navegação por teclado e leitor de
  tela (os rótulos já estão associados aos campos).

### Plataforma

- **Multi-loja / multi-tenant** com isolamento por unidade.
- **Fila real** (BullMQ ou similar) para campanhas e impressão em volume — o
  agendador atual é suficiente para um processo, não para vários.
- **Automações em worker dedicado** com advisory lock, para escalar
  horizontalmente.
- **Métricas e tracing** (OpenTelemetry) e alertas de fila parada ou falha de
  impressão.
- **Backup automatizado** com teste de restauração periódico.
- **Rotação de segredos** e autenticação em dois fatores para administradores.
- **mTLS ou restrição por IP** na ponte de impressão e na API de integração, além
  do token estático.

### Integração ODIN

Quando a API do ODIN existir, o contrato já está preparado
(`docs/ODIN_INTEGRATION.md`):

- Worker que drena `integration_events` com backoff e confirmação
- Sincronização bidirecional de clientes, produtos, pedidos, pagamentos e estoque
- Reconciliação periódica comparando `odin_id` para detectar divergência
- Webhooks de entrada do ODIN, reaproveitando a tabela de idempotência
- Decidir as cinco questões abertas da seção 6 daquele documento antes de
  implementar escrita
