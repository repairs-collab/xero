import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { createDatabase } from '../connection.js';
import { messageAttempts, outboundMessages } from '../schema/messaging.js';
import { organisations } from '../schema/organisation.js';
import { contacts, invoices } from '../schema/receivables.js';
import { invoiceChases, reminderSequences } from '../schema/reminders.js';
import { RecoveryReportRepository } from '../web.js';

const client = createDatabase(process.env.DATABASE_URL ?? 'postgres://bc5000:bc5000@localhost:5432/bc5000');
const tenants: string[] = [];
const date = (value: string) => new Date(`${value}T00:00:00.000Z`);
const range = { from: date('2026-11-01'), before: date('2026-12-01') };

afterEach(async () => {
  const ids = tenants.splice(0).reverse();
  for (const id of ids) {
    await client.db.delete(invoices).where(eq(invoices.organisationId, id));
  }
  for (const id of ids) {
    await client.db.delete(organisations).where(eq(organisations.id, id));
  }
});
afterAll(async () => client.pool.end());

async function account(customerName: string) {
  const organisationId = randomUUID();
  const contactId = randomUUID();
  const sequences = [randomUUID(), randomUUID()];
  tenants.push(organisationId);
  await client.db.insert(organisations).values({
    id: organisationId, name: customerName, xeroOrganisationId: randomUUID(),
    timeZone: 'Australia/Sydney', baseCurrency: 'AUD'
  });
  await client.db.insert(contacts).values({
    id: contactId, organisationId, xeroContactId: randomUUID(), name: customerName
  });
  await client.db.insert(reminderSequences).values(sequences.map((id, index) => ({
    id, organisationId, name: `Sequence ${index}`, mode: 'REVIEW' as const
  })));
  return { organisationId, contactId, sequences };
}

type InvoiceCase = {
  number: string;
  closure?: string;
  status?: 'PAID' | 'AUTHORISED' | 'VOIDED';
  type?: 'ACCREC' | 'ACCPAY';
  amountDue?: string;
  contactId?: string;
};

async function invoice(tenant: Awaited<ReturnType<typeof account>>, input: InvoiceCase) {
  const invoiceId = randomUUID();
  const { organisationId, contactId, sequences } = tenant;
  await client.db.insert(invoices).values({
    id: invoiceId, organisationId, xeroInvoiceId: randomUUID(),
    contactId: input.contactId ?? contactId, invoiceNumber: input.number,
    type: input.type ?? 'ACCREC', status: input.status ?? 'PAID',
    issueDate: '2026-10-01', dueDate: '2026-10-02', amountDue: input.amountDue ?? '0',
    currency: 'AUD', syncVersion: 1, total: '123.45', resolvedAt: date('2026-11-23')
  });
  if (input.closure !== undefined) {
    await client.db.insert(invoiceChases).values({
      organisationId, invoiceId, sequenceId: sequences[0]!,
      status: 'CLOSED', closedReason: 'XERO_PAID', closedAt: date(input.closure)
    });
  }
  return invoiceId;
}

async function sms(input: {
  organisationId: string;
  invoiceId: string;
  sent?: string;
  delivered?: string;
  source?: 'AUTOMATED_REMINDER' | 'MANUAL_REMINDER' | 'TEST_SMS';
  status?: 'DELIVERED' | 'FAILED' | 'ACCEPTED';
  attemptOrganisationId?: string;
  missingProviderId?: boolean;
}) {
  const outboundId = randomUUID();
  const status = input.status ?? 'DELIVERED';
  await client.db.insert(outboundMessages).values({
    id: outboundId, organisationId: input.organisationId, invoiceId: input.invoiceId,
    channel: 'SMS', source: input.source ?? 'AUTOMATED_REMINDER',
    recipientKey: 'recovery-report-fixture', status, idempotencyKey: randomUUID()
  });
  await client.db.insert(messageAttempts).values({
    organisationId: input.attemptOrganisationId ?? input.organisationId,
    outboundMessageId: outboundId, attemptNumber: 1, provider: 'SINCH',
    providerMessageId: input.missingProviderId ? null : randomUUID(), status,
    requestDispatchedAt: date(input.sent ?? '2026-11-03'),
    responseReceivedAt: date(input.delivered ?? '2026-11-04')
  });
}

describe('workspace recovery report', () => {
  it('deduplicates invoices, excludes other tenants, and only uses delivered reminders before the first paid observation', async () => {
    const own = await account('Own customer');
    const other = await account('Other workspace customer');
    const valid = await invoice(own, { number: 'INV-ONE', closure: '2026-11-14' });
    const foreign = await invoice(other, { number: 'INV-OTHER', closure: '2026-11-21' });
    await sms({ ...own, invoiceId: valid });
    await sms({ ...own, invoiceId: valid, delivered: '2026-11-05' });
    await sms({ ...own, invoiceId: valid, delivered: '2026-11-16' });
    await sms({ ...own, invoiceId: valid, delivered: '2026-11-02' });
    await sms({ ...other, invoiceId: foreign });
    await client.db.insert(invoiceChases).values({
      organisationId: own.organisationId, invoiceId: valid, sequenceId: own.sequences[1]!,
      status: 'CLOSED', closedReason: 'XERO_PAID', closedAt: date('2026-11-16')
    });

    for (const [number, closure, message] of [
      ['PAID-BEFORE-DELIVERY', '2026-11-03', {}],
      ['SAME-MOMENT', '2026-11-04', {}],
      ['OLD-CLOSURE', '2026-10-30', { sent: '2026-10-19', delivered: '2026-10-20' }],
      ['FIRST-OUTSIDE', '2026-12-01', {}],
      ['ACCEPTED', '2026-11-21', { status: 'ACCEPTED' }],
      ['FAILED', '2026-11-21', { status: 'FAILED' }],
      ['TEST', '2026-11-21', { source: 'TEST_SMS' }],
      ['MISSING-PROVIDER-ID', '2026-11-21', { missingProviderId: true }],
      ['WRONG-ATTEMPT-TENANT', '2026-11-21', { attemptOrganisationId: other.organisationId }]
    ] as const) {
      const invoiceId = await invoice(own, { number, closure });
      await sms({ ...own, invoiceId, ...message });
      if (number === 'OLD-CLOSURE') {
        await client.db.insert(invoiceChases).values({
          organisationId: own.organisationId, invoiceId, sequenceId: own.sequences[1]!,
          status: 'CLOSED', closedReason: 'XERO_PAID', closedAt: date('2026-11-16')
        });
      }
    }
    for (const [number, overrides] of [
      ['UNPAID', { status: 'AUTHORISED' }],
      ['NONZERO-BALANCE', { amountDue: '1.00' }],
      ['NOT-SALES-INVOICE', { type: 'ACCPAY' }]
    ] as const) {
      const invoiceId = await invoice(own, { number, closure: '2026-11-21', ...overrides });
      await sms({ ...own, invoiceId });
    }
    const crossMessage = await invoice(own, { number: 'FOREIGN-MESSAGE', closure: '2026-11-21' });
    await sms({ ...other, invoiceId: crossMessage });
    const crossChase = await invoice(own, { number: 'FOREIGN-CHASE' });
    await sms({ ...own, invoiceId: crossChase });
    await client.db.insert(invoiceChases).values({
      organisationId: other.organisationId, invoiceId: crossChase, sequenceId: other.sequences[0]!,
      status: 'CLOSED', closedReason: 'XERO_PAID', closedAt: date('2026-11-21')
    });

    const report = await new RecoveryReportRepository(client.db).report(own.organisationId, range, { limit: 25, offset: 0 });
    expect(report).toEqual({
      total: 1,
      rows: [{
        invoiceId: valid, invoiceNumber: 'INV-ONE', customerName: 'Own customer',
        firstSmsDeliveredAt: date('2026-11-04'), paidObservedAt: date('2026-11-14'), deliveredSms: 2
      }]
    });
  });

  it('keeps the count across pages and does not expose a foreign contact name', async () => {
    const own = await account('Local customer');
    const other = await account('Foreign contact that must not be visible');
    const recent = await invoice(own, { number: 'INV-RECENT', closure: '2026-11-14', contactId: other.contactId });
    const older = await invoice(own, { number: 'INV-OLDER', closure: '2026-11-13' });
    await sms({ ...own, invoiceId: recent, source: 'MANUAL_REMINDER' });
    await sms({ ...own, invoiceId: older });

    const repository = new RecoveryReportRepository(client.db);
    expect(await repository.report(own.organisationId, range)).toEqual({ total: 2, rows: [] });
    const first = await repository.report(own.organisationId, range, { limit: 1, offset: 0 });
    expect(first).toMatchObject({ total: 2, rows: [{ invoiceId: recent, customerName: null }] });
    const second = await repository.report(own.organisationId, range, { limit: 1, offset: 1 });
    expect(second).toMatchObject({ total: 2, rows: [{ invoiceId: older, customerName: 'Local customer' }] });
  });
});
