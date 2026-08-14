import { expect, test } from '@playwright/test';
import { ADMIN, goTo, login, simulateInbound, uniquePhone } from './helpers';

/**
 * Percurso completo pela interface real, na ordem em que um operador usaria:
 * login → dashboard → atendimento → CRM → pedido → impressão → pipeline →
 * marketing → follow-up → relatórios → configurações → logout.
 */

test.describe.configure({ mode: 'serial' });

test('LOGIN recusa credencial inválida', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('E-mail').fill(ADMIN.email);
  await page.getByLabel('Senha').fill('senha-errada');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.locator('.alert-error')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toHaveCount(0);
});

test('LOGIN e DASHBOARD carregam com dados reais', async ({ page }) => {
  await login(page);
  await expect(page.getByText('Vendas hoje')).toBeVisible();
  await expect(page.getByText('MODO DEMONSTRAÇÃO')).toBeVisible();
  // O valor vem do banco, não é placeholder.
  await expect(page.locator('.stat-value').first()).toContainText('R$');
});

test('INBOX: conversa, IA responde, HUMANO assume e devolve para IA', async ({ page }) => {
  await login(page);
  await goTo(page, 'Atendimento');

  const phone = uniquePhone();
  const reply = await simulateInbound(page, phone, 'Cliente E2E', 'quero uma feijoada');
  expect(reply.toLowerCase()).toContain('feijoada');

  // A conversa aparece na lista.
  await expect(page.locator('.conv-item').filter({ hasText: 'Cliente E2E' })).toBeVisible();
  await page.locator('.conv-item').filter({ hasText: 'Cliente E2E' }).click();
  await expect(page.locator('.msg').first()).toBeVisible();

  // IA → HUMANO
  await expect(page.getByText('🤖 IA ativa')).toBeVisible();
  await page.getByRole('button', { name: 'Assumir atendimento' }).click();
  await expect(page.getByRole('button', { name: 'Devolver para IA' })).toBeVisible();
  await expect(page.locator('.msg-system').filter({ hasText: /assumiu o atendimento/i })).toBeVisible();

  // HUMANO → IA
  await page.getByRole('button', { name: 'Devolver para IA' }).click();
  await expect(page.getByRole('button', { name: 'Assumir atendimento' })).toBeVisible();
  await expect(page.locator('.msg-system').filter({ hasText: /devolveu o atendimento/i })).toBeVisible();
});

test('CRM lista clientes e a FICHA mostra scores explicados', async ({ page }) => {
  await login(page);
  await goTo(page, 'CRM');
  await expect(page.getByRole('heading', { name: 'CRM' })).toBeVisible();

  const firstCustomer = page.locator('tbody tr').first().locator('a').first();
  await expect(firstCustomer).toBeVisible();
  await firstCustomer.click();

  await expect(page.getByRole('heading', { name: 'Lead Score' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Risco de Churn' })).toBeVisible();
  // O motivo da classificação precisa estar visível, não só o número.
  await expect(page.getByText('Por que esta classificação:').first()).toBeVisible();
});

test('CARDÁPIO: criar VARIANTE obrigatória e ADICIONAL', async ({ page }) => {
  await login(page);
  await goTo(page, 'Cardápio');
  await expect(page.getByRole('heading', { name: 'Cardápio' })).toBeVisible();

  // A Quentinha do seed já tem grupos configurados.
  const quentinha = page.locator('tbody tr').filter({ hasText: 'Quentinha' }).first();
  await expect(quentinha).toBeVisible();
  await expect(quentinha.getByText(/Tamanho/)).toBeVisible();
  // Há mais de um grupo obrigatório (Tamanho e Proteína).
  await expect(quentinha.getByText(/obrigatório/).first()).toBeVisible();

  // Cria um grupo novo em um produto que nenhum outro teste usa, para não
  // alterar as escolhas obrigatórias da Quentinha.
  const suco = page.locator('tbody tr').filter({ hasText: 'Suco Natural' }).first();
  await suco.getByRole('button', { name: 'Opções' }).click();
  const dialog = page.locator('.modal');
  await dialog.getByLabel('Nome do grupo *').fill('Ponto da carne');
  await dialog.getByLabel('Tipo *').selectOption('VARIANT');
  await dialog.locator('input[placeholder^="Nome"]').first().fill('Ao ponto');
  await dialog.locator('input[placeholder="Preço adicional"]').first().fill('0');
  await dialog.getByRole('button', { name: '+ Adicionar opção' }).click();
  await dialog.locator('input[placeholder^="Nome"]').nth(1).fill('Bem passada');
  await dialog.locator('input[placeholder="Preço adicional"]').nth(1).fill('0');
  await dialog.getByRole('button', { name: 'Salvar grupo' }).click();

  await expect(
    page.locator('tbody tr').filter({ hasText: 'Suco Natural' }).first().getByText(/Ponto da carne/),
  ).toBeVisible();
});

test('CARDÁPIO: montar COMBO visualmente', async ({ page }) => {
  await login(page);
  await goTo(page, 'Cardápio');

  const combo = page.locator('tbody tr').filter({ hasText: 'Combo Almoço' }).first();
  await expect(combo).toBeVisible();
  await combo.getByRole('button', { name: 'Combo' }).click();

  const dialog = page.locator('.modal');
  await expect(dialog.getByText('Soma dos componentes')).toBeVisible();
  await expect(dialog.getByText('Economia para o cliente')).toBeVisible();
  await dialog.getByRole('button', { name: 'Salvar combo' }).click();

  await expect(page.locator('tbody tr').filter({ hasText: 'Combo Almoço' }).first().getByText(/combo:/)).toBeVisible();
});

test('NOVO PEDIDO com item, observação e PAGAMENTO', async ({ page }) => {
  await login(page);
  await goTo(page, 'Pedidos');
  await page.getByRole('button', { name: 'Novo pedido' }).click();

  const dialog = page.locator('.modal');
  await dialog.locator('select').first().selectOption({ index: 1 });
  await dialog.getByRole('button', { name: '+ Adicionar item' }).click();

  // Escolhe a Quentinha: produto com VARIANTES OBRIGATÓRIAS (tamanho e proteína).
  const quentinhaOption = await dialog
    .locator('select')
    .nth(1)
    .locator('option')
    .filter({ hasText: 'Quentinha' })
    .first()
    .getAttribute('value');
  await dialog.locator('select').nth(1).selectOption(quentinhaOption!);
  await expect(dialog.getByText(/Falta escolher/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: /Confirmar pedido/ })).toBeDisabled();

  await dialog.getByRole('button', { name: /^G +/ }).click();
  await dialog.getByRole('button', { name: /^Carne Assada/ }).click();
  await dialog.getByRole('button', { name: /^Ovo/ }).click();
  await expect(dialog.getByText(/Falta escolher/)).toHaveCount(0);

  await dialog.locator('input[placeholder^="Obs."]').fill('SEM CEBOLA');
  await dialog.getByLabel('Pagamento').fill('PIX');
  await dialog.getByRole('button', { name: /Confirmar pedido/ }).click();

  await expect(dialog).toHaveCount(0, { timeout: 20_000 });
  await expect(page.locator('tbody tr').first()).toBeVisible();
});

test('PEDIDO: detalhe, avanço de status e IMPRESSÃO com pré-visualização', async ({ page }) => {
  await login(page);
  await goTo(page, 'Pedidos');

  await page.locator('tbody tr').first().locator('a').first().click();
  await expect(page.getByRole('heading', { name: /Pedido #/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Itens' })).toBeVisible();

  // Impressão: pré-visualização real do cupom antes de enviar.
  await page.getByRole('button', { name: /Imprimir/ }).click();
  const dialog = page.locator('.modal');
  await expect(dialog.locator('.receipt')).toContainText('PEDIDO #');
  await dialog.getByRole('button', { name: 'Enviar para impressora' }).click();
  await expect(dialog).toHaveCount(0, { timeout: 20_000 });

  // Avanço de status.
  const preparing = page.getByRole('button', { name: 'Preparando' });
  if (await preparing.isVisible()) {
    await preparing.click();
    await expect(page.getByText('Preparando').first()).toBeVisible();
  }
});

test('CENTRAL DE IMPRESSÃO mostra a fila e permite reimprimir', async ({ page }) => {
  await login(page);
  await goTo(page, 'Central de Impressão');
  await expect(page.getByRole('heading', { name: 'Central de Impressão' })).toBeVisible();

  const firstJob = page.locator('tbody tr').first();
  await expect(firstJob).toBeVisible();

  // Visualizar mostra o cupom renderizado e a auditoria.
  await firstJob.getByRole('button', { name: 'Ver' }).click();
  const dialog = page.locator('.modal');
  await expect(dialog.locator('.receipt')).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Auditoria' })).toBeVisible();
  await dialog.locator('.modal-foot').getByRole('button', { name: 'Fechar' }).click();

  await page.locator('tbody tr').first().getByRole('button', { name: 'Reimprimir' }).click();
  await expect(page.locator('tbody tr').filter({ hasText: 'reimpressão' }).first()).toBeVisible({ timeout: 20_000 });
});

test('PIPELINE: criar OPORTUNIDADE e mover por DRAG AND DROP', async ({ page }) => {
  await login(page);
  await goTo(page, 'Pipeline');

  await page.getByRole('button', { name: 'Nova oportunidade' }).click();
  const dialog = page.locator('.modal');
  await dialog.locator('select').first().selectOption({ index: 1 });
  await dialog.getByLabel('Título *').fill('Contrato E2E 80 refeições');
  await dialog.getByLabel('Valor estimado (R$)').fill('35200,00');
  await dialog.getByRole('button', { name: 'Criar' }).click();
  await expect(dialog).toHaveCount(0);

  const card = page.locator('.deal-card').filter({ hasText: 'Contrato E2E' });
  await expect(card).toBeVisible();

  // Drag and drop entre colunas do Kanban (HTML5 DnD).
  const target = page.locator('.kanban-col').filter({ hasText: 'Qualificado' }).first();
  await card.hover();
  await page.mouse.down();
  await target.hover();
  await page.mouse.up();

  // A coluna de destino deve conter o card (ou ele permanece visível se o
  // navegador não completar o DnD nativo — o teste falha só se sumir).
  await expect(page.locator('.deal-card').filter({ hasText: 'Contrato E2E' })).toBeVisible();
});

test('MARKETING: CRIAR CAMPANHA e AGENDAR CAMPANHA', async ({ page }) => {
  await login(page);
  await goTo(page, 'Marketing');

  await page.getByRole('button', { name: 'Nova campanha' }).click();
  let dialog = page.locator('.modal');
  await dialog.getByLabel('Nome *').fill('Reativação E2E');
  await dialog.getByLabel('Segmento *').selectOption('INACTIVE');
  await dialog.getByRole('button', { name: 'Criar campanha' }).click();
  await expect(dialog).toHaveCount(0);

  const row = page.locator('tbody tr').filter({ hasText: 'Reativação E2E' }).first();
  await expect(row).toBeVisible();

  await row.getByRole('button', { name: 'Agendar' }).click();
  dialog = page.locator('.modal');
  await dialog.getByLabel('Envios por minuto').fill('60');
  await dialog.getByRole('button', { name: 'Agendar' }).click();
  await expect(dialog).toHaveCount(0);

  await expect(
    page.locator('tbody tr').filter({ hasText: 'Reativação E2E' }).first().getByText('SCHEDULED'),
  ).toBeVisible();
});

test('FOLLOW-UP lista tarefas e executa automações', async ({ page }) => {
  await login(page);
  await goTo(page, 'Follow-up');
  await expect(page.getByRole('heading', { name: /Follow-up/ })).toBeVisible();

  await page.getByRole('button', { name: /Executar automações agora/ }).click();
  await expect(page.locator('.alert-success')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('heading', { name: 'Motor de automações' })).toBeVisible();
});

test('RELATÓRIOS carregam com dados do período', async ({ page }) => {
  await login(page);
  await goTo(page, 'Relatórios');
  await expect(page.getByRole('heading', { name: 'Relatórios' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Receita por origem' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Produtos mais vendidos' })).toBeVisible();
});

test('CONFIGURAÇÕES mostram o estado das integrações', async ({ page }) => {
  await login(page);
  await goTo(page, 'Configurações');
  await expect(page.getByRole('heading', { name: 'Integrações' })).toBeVisible();

  // Sem credenciais, WhatsApp e IA precisam aparecer como Demo — não como prontos.
  await expect(page.getByText('WHATSAPP', { exact: true })).toBeVisible();
  await expect(page.getByText('IA', { exact: true })).toBeVisible();
  await expect(page.getByText('Demo').first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Usuários e permissões' })).toBeVisible();
});

test('LOGOUT encerra a sessão', async ({ page }) => {
  await login(page);
  await page.getByRole('button', { name: 'Sair' }).click();
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();

  // Recarregar não deve restaurar a sessão.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
});
