import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { RecoveryReportsView } from './recovery-reports-view.js';

const props = {
  report: { total: 0, rows: [] },
  days: 30 as const,
  page: 1,
  pageSize: 25,
  hasNextPage: false,
  hasSyncHistory: true,
  lastXeroSync: '4 Dec 2026, 09:00',
  timeZone: 'Australia/Sydney',
  xeroSyncHealth: 'CURRENT' as const,
  visibleLimit: 25_025
};

describe('RecoveryReportsView', () => {
  it('shows a true zero for observed invoices, not for disabled payment-link tracking', () => {
    const markup = renderToStaticMarkup(<RecoveryReportsView {...props} />);

    expect(markup).toContain('<dt>Invoices marked paid after an SMS</dt><dd>0</dd>');
    expect(markup).toMatch(/SMS payment-link tracking:<\/strong>\s*<span[^>]*>Not enabled<\/span>/);
    expect(markup).toContain('The report cannot tell whether the customer used the SMS link or how much they paid.');
  });

  it('does not show an observed zero before the first successful Xero sync', () => {
    const markup = renderToStaticMarkup(
      <RecoveryReportsView
        {...props}
        hasSyncHistory={false}
        lastXeroSync="No successful sync recorded"
        xeroSyncHealth="FIRST_SYNC_PENDING"
      />
    );

    expect(markup).toContain('<dt>Invoices marked paid after an SMS</dt><dd>Not available</dd>');
    expect(markup).toContain('The report will be available after a successful Xero sync.');
  });

  it('qualifies a zero-match result when a previous Xero sync is delayed', () => {
    const delayed = { ...props, xeroSyncHealth: 'DELAYED' as const };
    const markup = renderToStaticMarkup(<RecoveryReportsView {...delayed} />);

    expect(markup).toContain('Xero sync delayed');
    expect(markup).toContain('Results may be incomplete');
    expect(markup).toContain('No matches in the available Xero data for this period.');
  });

  it('does not warn of incomplete data when the Xero sync is current', () => {
    const markup = renderToStaticMarkup(<RecoveryReportsView {...props} />);

    expect(markup).not.toContain('Results may be incomplete');
    expect(markup).toContain('No invoices in this period had a delivered SMS followed by a reminder closed as paid.');
  });

  it('explains how many matching invoices can be viewed when the details list is capped', () => {
    const capped = {
      ...props,
      report: {
        total: 25_030,
        rows: [{
          invoiceId: 'fixture-invoice',
          invoiceNumber: 'INV-REPORT',
          customerName: 'Fictional customer',
          paidObservedAt: new Date('2026-12-04T01:00:00Z'),
          firstSmsDeliveredAt: new Date('2026-12-03T01:00:00Z'),
          deliveredSms: 1
        }]
      },
      hasNextPage: true
    };
    const markup = renderToStaticMarkup(<RecoveryReportsView {...capped} />);

    expect(markup).toContain('Reminder closed as paid</th>');
    expect(markup).toContain('not when the customer paid');
    expect(markup).not.toContain('Paid status first seen');
    expect(markup).toContain('the most recent 25,025 of 25,030 matches');
    expect(markup).toContain('1 to 1 of 25,025');
    expect(markup).not.toContain('1 to 1 of 25,030');
  });
});
