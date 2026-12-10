import type { RecoveryReport } from '@bc5000/db/web';
import Link from 'next/link';

import type { RecoveryReportDays } from '../server/recovery-report-window.js';
import { xeroSyncHealthCopy, type XeroSyncHealth } from '../server/xero-sync-health.js';

const quantity = new Intl.NumberFormat('en-AU');
const reportHref = (days: RecoveryReportDays, page: number) =>
  `/reports?days=${days}${page === 1 ? '' : `&page=${page}`}`;

export function RecoveryReportsView({
  report,
  days,
  page,
  pageSize,
  hasNextPage,
  visibleLimit,
  hasSyncHistory,
  lastXeroSync,
  xeroSyncHealth,
  timeZone
}: {
  report: RecoveryReport;
  days: RecoveryReportDays;
  page: number;
  pageSize: number;
  hasNextPage: boolean;
  visibleLimit: number;
  hasSyncHistory: boolean;
  lastXeroSync: string;
  xeroSyncHealth: XeroSyncHealth;
  timeZone: string;
}) {
  const isCurrent = xeroSyncHealth === 'CURRENT';
  const visibleTotal = Math.min(visibleLimit, report.total);
  const time = new Intl.DateTimeFormat('en-AU', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone
  });
  return (
    <div className="page-stack">
      <header className="page-heading page-heading--split">
        <div>
          <span className="eyebrow">Collections reporting</span>
          <h1>Recovery reports</h1>
          <p>See which invoices Xero showed as paid after an SMS reminder was delivered.</p>
        </div>
        <nav className="recovery-range" aria-label="Recovery reporting period">
          <Link className={days === 30 ? 'button button--primary' : 'button'} href={reportHref(30, 1)} aria-current={days === 30 ? 'page' : undefined}>Last 30 days</Link>
          <Link className={days === 90 ? 'button button--primary' : 'button'} href={reportHref(90, 1)} aria-current={days === 90 ? 'page' : undefined}>Last 90 days</Link>
        </nav>
      </header>

      <section className="panel recovery-report-summary" aria-labelledby="recovery-summary-heading">
        <div className="panel__heading">
          <div>
            <span className="eyebrow">Last {days} days</span>
            <h2 id="recovery-summary-heading">Recovery summary</h2>
          </div>
          <span className="recovery-sync">Last successful Xero sync: <strong>{lastXeroSync}</strong></span>
        </div>
        {!isCurrent && (
          <p className="recovery-note recovery-sync-warning">
            <strong>{xeroSyncHealthCopy[xeroSyncHealth].label}.</strong>
            {' '}Results may be incomplete. {xeroSyncHealthCopy[xeroSyncHealth].description}
          </p>
        )}
        <dl className="recovery-metrics">
          <div style={{ gridColumn: '1 / -1' }}>
            <dt>Invoices marked paid after an SMS</dt>
            <dd>{hasSyncHistory ? quantity.format(report.total) : 'Not available'}</dd>
          </div>
        </dl>
        <p className="recovery-note">
          An invoice counts once if it is still marked paid in Xero and a confirmed SMS for that invoice
          was delivered before the first reminder closure recorded as paid. The customer may have paid earlier;
          this does not prove the SMS led to payment.
        </p>
        <p className="recovery-note">
          <strong>SMS payment-link tracking:</strong>{' '}
          <span className="status-chip status-chip--muted">Not enabled</span>
          {' '}The report cannot tell whether the customer used the SMS link or how much they paid.
        </p>
      </section>

      <section className="panel recovery-report-details" aria-labelledby="recovery-invoices-heading">
        <div className="panel__heading">
          <div>
            <h2 id="recovery-invoices-heading">Matched invoices</h2>
            <p>Times are in {timeZone}. The paid column shows when AccountPulse closed the reminder because Xero showed the invoice as paid, not when the customer paid.</p>
          </div>
        </div>
        {visibleTotal < report.total && (
          <p className="recovery-note">
            Invoice details are limited to the most recent {quantity.format(visibleTotal)} of {quantity.format(report.total)} matches.
            {' '}Choose a shorter reporting period to narrow the list.
          </p>
        )}
        {report.rows.length === 0 ? (
          <p className="recovery-note">
            {hasSyncHistory
              ? report.total === 0
                ? isCurrent
                  ? 'No invoices in this period had a delivered SMS followed by a reminder closed as paid.'
                  : 'No matches in the available Xero data for this period.'
                : 'No invoices on this page. Choose a reporting period to start again.'
              : 'The report will be available after a successful Xero sync.'}
          </p>
        ) : (
          <div className="recovery-table-wrap" role="region" aria-label="Matched invoice details" tabIndex={0}>
            <table className="recovery-table">
              <thead>
                <tr>
                  <th scope="col">Invoice</th>
                  <th scope="col">Customer</th>
                  <th scope="col">First SMS delivered</th>
                  <th scope="col">Reminder closed as paid</th>
                  <th scope="col">SMS delivered before closure</th>
                </tr>
              </thead>
              <tbody>
                {report.rows.map((row) => (
                  <tr key={row.invoiceId}>
                    <th scope="row"><Link href={`/invoices/${row.invoiceId}`}>{row.invoiceNumber}</Link></th>
                    <td>{row.customerName ?? 'Not available'}</td>
                    <td><time dateTime={row.firstSmsDeliveredAt.toISOString()}>{time.format(row.firstSmsDeliveredAt)}</time></td>
                    <td><time dateTime={row.paidObservedAt.toISOString()}>{time.format(row.paidObservedAt)}</time></td>
                    <td>{quantity.format(row.deliveredSms)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {report.total > 0 && (page > 1 || hasNextPage) && (
          <nav className="recovery-pagination" aria-label="Matched invoice pages">
            {page > 1 && (
              <Link className="button" href={reportHref(days, page - 1)}>Previous page</Link>
            )}
            {report.rows.length > 0 && (
              <span>
                {quantity.format((page - 1) * pageSize + 1)} to {quantity.format((page - 1) * pageSize + report.rows.length)} of {quantity.format(visibleTotal)}
              </span>
            )}
            {hasNextPage && (
              <Link className="button" href={reportHref(days, page + 1)}>Next page</Link>
            )}
          </nav>
        )}
      </section>
    </div>
  );
}
