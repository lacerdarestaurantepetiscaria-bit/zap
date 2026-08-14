import { expect, type Page } from '@playwright/test';

export const ADMIN = { email: 'admin@odin.local', password: 'odin1234' };

/** Faz login pela interface real e espera o shell aparecer. */
export async function login(page: Page, user = ADMIN) {
  await page.goto('/');
  await page.getByLabel('E-mail').fill(user.email);
  await page.getByLabel('Senha').fill(user.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
}

/** Navega pelo menu lateral (ou pelo menu móvel quando ele estiver ativo). */
export async function goTo(page: Page, label: string) {
  const menuToggle = page.getByRole('button', { name: 'Menu' });
  if (await menuToggle.isVisible()) await menuToggle.click();
  await page.getByRole('link', { name: new RegExp(label, 'i') }).first().click();
}

/**
 * Envia uma mensagem pelo simulador do Inbox, que percorre exatamente o mesmo
 * caminho do webhook real da Meta.
 */
export async function simulateInbound(page: Page, phone: string, name: string, text: string) {
  await page.getByRole('button', { name: /Simular mensagem recebida/i }).click();
  const dialog = page.locator('.modal');
  await dialog.getByLabel('Telefone').fill(phone);
  await dialog.getByLabel('Nome').fill(name);
  await dialog.getByLabel('Mensagem').fill(text);
  await dialog.getByRole('button', { name: 'Enviar' }).click();
  await expect(dialog.locator('.alert-success')).toBeVisible({ timeout: 30_000 });
  const reply = await dialog.locator('.alert-success').innerText();
  // O rodapé tem o botão de ação; o cabeçalho tem o "X" com o mesmo rótulo.
  await dialog.locator('.modal-foot').getByRole('button', { name: 'Fechar' }).click();
  await expect(dialog).toHaveCount(0);
  return reply;
}

export function uniquePhone(): string {
  return `5521${Math.floor(900_000_000 + Math.random() * 89_999_999)}`;
}
