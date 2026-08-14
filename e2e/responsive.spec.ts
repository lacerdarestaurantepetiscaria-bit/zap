import { expect, test, type Page } from '@playwright/test';
import { login } from './helpers';

/**
 * Verificação de layout nas larguras exigidas.
 *
 * O critério objetivo é: a página NUNCA rola horizontalmente. Overflow lateral é
 * o defeito que inutiliza uma interface no celular, e é medível — diferente de
 * "parece bom".
 */
const WIDTHS = [375, 390, 430, 768, 1024, 1280];

const PAGES = [
  { path: '/', name: 'Dashboard' },
  { path: '/inbox', name: 'Atendimento' },
  { path: '/orders', name: 'Pedidos' },
  { path: '/crm', name: 'CRM' },
  { path: '/pipeline', name: 'Pipeline' },
  { path: '/print', name: 'Impressão' },
  { path: '/catalog', name: 'Cardápio' },
  { path: '/marketing', name: 'Marketing' },
  { path: '/reports', name: 'Relatórios' },
  { path: '/settings', name: 'Configurações' },
];

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(0, doc.scrollWidth - doc.clientWidth);
  });
}

test.describe('layout responsivo', () => {
  for (const width of WIDTHS) {
    test(`sem rolagem horizontal em ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await login(page);

      for (const target of PAGES) {
        await page.goto(target.path);
        // Espera o conteúdo assentar antes de medir.
        await page.waitForTimeout(400);

        const overflow = await horizontalOverflow(page);
        expect(overflow, `${target.name} (${target.path}) em ${width}px`).toBeLessThanOrEqual(2);
      }
    });
  }

  test('sidebar vira menu no celular e abre ao toque', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page);

    const toggle = page.getByRole('button', { name: 'Menu' });
    await expect(toggle).toBeVisible();

    // Fora da tela até ser aberta.
    const sidebar = page.locator('.sidebar');
    const before = await sidebar.evaluate((el) => el.getBoundingClientRect().x);
    expect(before).toBeLessThan(0);

    await toggle.click();
    await page.waitForTimeout(400);
    const after = await sidebar.evaluate((el) => el.getBoundingClientRect().x);
    expect(after).toBeGreaterThanOrEqual(0);
  });

  test('Inbox é utilizável no celular', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await login(page);
    await page.goto('/inbox');

    // Lista e conversa precisam caber e ser roláveis verticalmente, não lateralmente.
    await expect(page.locator('.inbox-list')).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(2);

    const conv = page.locator('.conv-item').first();
    if (await conv.isVisible()) {
      await conv.click();
      await expect(page.locator('.chat-body')).toBeVisible();
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(2);
    }
  });

  test('tabelas largas rolam dentro do próprio contêiner', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await login(page);
    await page.goto('/orders');
    await page.waitForTimeout(400);

    const wrap = page.locator('.table-wrap').first();
    await expect(wrap).toBeVisible();

    // O contêiner rola; a página, não.
    const scrollable = await wrap.evaluate((el) => el.scrollWidth > el.clientWidth);
    const pageOverflow = await horizontalOverflow(page);
    expect(pageOverflow).toBeLessThanOrEqual(2);
    // Se a tabela é mais larga que a tela, ela precisa rolar internamente.
    if (scrollable) {
      const overflowStyle = await wrap.evaluate((el) => getComputedStyle(el).overflowX);
      expect(['auto', 'scroll']).toContain(overflowStyle);
    }
  });

  test('modais cabem na tela do celular', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await login(page);
    await page.goto('/orders');

    await page.getByRole('button', { name: 'Novo pedido' }).click();
    const modal = page.locator('.modal');
    await expect(modal).toBeVisible();

    const box = await modal.boundingBox();
    expect(box!.width).toBeLessThanOrEqual(375);
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(2);
  });
});
