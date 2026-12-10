import { createDatabase, invoiceChases, invoices, messageAttempts, outboundMessages } from '@bc5000/db';
import { launchScenario } from '@bc5000/testing';
import { expect, test } from '@playwright/test';

import { loginAs, resetLaunchScenario } from './fixtures.js';

test('recovery counts agree with Overview and expand to 90 days without inventing SMS payment attribution', async ({ page }) => {
  await resetLaunchScenario();
  await seedPaidInvoicesWithSms();
  await loginAs(page, 'ADMIN');
  await page.goto('/');

  const overview = page.locator('article').filter({
    has: page.getByRole('heading', { name: 'Recovery', exact: true })
  });
  await expect(overview.getByText('Invoices marked paid after an SMS', { exact: true })).toBeVisible();
  await expect(overview.getByText('1', { exact: true })).toBeVisible();
  await expect(overview.getByText('Not enabled', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Reports', exact: true })).toBeVisible();
  await overview.getByRole('link', { name: 'View recovery reports' }).click();

  await expect(page).toHaveURL(/\/reports(?:\?|$)/);
  await expect(page.getByRole('heading', { name: 'Recovery reports', exact: true })).toBeVisible();
  const summary = page.getByRole('region', { name: 'Recovery summary' });
  await expect(summary.getByText('Invoices marked paid after an SMS', { exact: true })).toBeVisible();
  await expect(summary.getByText('1', { exact: true })).toBeVisible();
  await expect(summary.getByText('SMS payment-link tracking:', { exact: true })).toBeVisible();
  await expect(summary.getByText('Not enabled', { exact: true })).toBeVisible();
  const recentInvoice = page.getByRole('link', { name: 'INV-RECOVERY-RECENT' });
  const olderInvoice = page.getByRole('link', { name: 'INV-RECOVERY-OLDER' });
  await expect(recentInvoice).toHaveAttribute('href', /^\/invoices\//);
  await expect(olderInvoice).toHaveCount(0);
  await expect(page.getByRole('row').filter({ has: recentInvoice }).locator('time')).toHaveCount(2);

  await page.getByRole('link', { name: 'Last 90 days' }).click();
  await expect(page).toHaveURL(/\/reports\?days=90$/);
  await expect(summary.getByText('2', { exact: true })).toBeVisible();
  await expect(recentInvoice).toBeVisible();
  await expect(olderInvoice).toBeVisible();
});

async function seedPaidInvoicesWithSms() {
  const database = createDatabase(process.env.DATABASE_URL ?? 'postgres://bc5000:bc5000@127.0.0.1:5432/bc5000');
  const today = Date.now();
  const daysAgo = (days: number) => new Date(today - days * 86_400_000);
  const { organisationId, contactId, sequenceId } = launchScenario;
  try {
    await database.db.transaction(async (transaction) => {
      for (const [label, age] of [['RECENT', 7], ['OLDER', 45]] as const) {
        const [invoice] = await transaction.insert(invoices).values({
          organisationId, contactId, xeroInvoiceId: `fixture-recovery-${label}`,
          invoiceNumber: `INV-RECOVERY-${label}`, type: 'ACCREC', status: 'PAID',
          amountDue: '0', total: '100', currency: 'AUD', syncVersion: 1,
          issueDate: '2026-01-01', dueDate: '2026-02-01'
        }).returning({ id: invoices.id });
        if (invoice === undefined) throw new Error('Recovery fixture invoice was not created');
        await transaction.insert(invoiceChases).values({
          organisationId, invoiceId: invoice.id, sequenceId, status: 'CLOSED',
          closedReason: 'XERO_PAID', closedAt: daysAgo(age)
        });
        const [message] = await transaction.insert(outboundMessages).values({
          organisationId, invoiceId: invoice.id, channel: 'SMS', recipientKey: 'fixture-recipient',
          source: 'MANUAL_REMINDER', status: 'DELIVERED', idempotencyKey: `fixture-recovery-${label}`
        }).returning({ id: outboundMessages.id });
        if (message === undefined) throw new Error('Recovery fixture message was not created');
        await transaction.insert(messageAttempts).values({
          organisationId, outboundMessageId: message.id, attemptNumber: 1, provider: 'SINCH', status: 'DELIVERED',
          providerMessageId: `fixture-recovery-${label}`, requestDispatchedAt: daysAgo(age + 2),
          responseReceivedAt: daysAgo(age + 1)
        });
      }
    });
  } finally {
    await database.pool.end();
  }
}
