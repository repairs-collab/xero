import { authorise } from '@bc5000/auth';
import {
  organisations,
  providerConnections,
  RECOVERY_REPORT_MAX_OFFSET,
  RECOVERY_REPORT_PAGE_LIMIT,
  RecoveryReportRepository,
  xeroConnections
} from '@bc5000/db/web';
import { and, eq } from 'drizzle-orm';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { RecoveryReportsView } from '../../../components/recovery-reports-view.js';
import { LegalAcceptanceRequired } from '../../../server/legal-acceptance.js';
import { recoveryReportWindow, type RecoveryReportDays } from '../../../server/recovery-report-window.js';
import { getDatabaseClient, requireWebAcceptedSession } from '../../../server/runtime.js';
import { formatLastXeroSync, getXeroSyncHealth } from '../../../server/xero-sync-health.js';

type SearchParameters = Record<string, string | string[] | undefined>;

export default async function RecoveryReportsPage({
  searchParams
}: {
  searchParams: Promise<SearchParameters>;
}) {
  const request = new Request('http://localhost/reports', { headers: await headers() });
  const session = await requireWebAcceptedSession(request).catch((error: unknown) => {
    if (error instanceof LegalAcceptanceRequired) {
      redirect('/account/accept-terms?returnTo=%2Freports');
    }
    throw error;
  });
  const organisationId = session.memberships[0]?.organisationId;
  if (organisationId === undefined) throw new Error('No active organisation membership');
  authorise(session, 'outbox.read', organisationId);

  const parameters = await searchParams;
  const days: RecoveryReportDays = parameters.days === '90' ? 90 : 30;
  const pageSize = RECOVERY_REPORT_PAGE_LIMIT;
  const maximumPage = RECOVERY_REPORT_MAX_OFFSET / pageSize + 1;
  const requestedPage = typeof parameters.page === 'string' && /^[1-9]\d{0,3}$/.test(parameters.page)
    ? Number(parameters.page)
    : 1;
  const page = Math.min(requestedPage, maximumPage);
  const offset = (page - 1) * pageSize;
  const now = new Date();
  const window = recoveryReportWindow(now, days);
  const database = getDatabaseClient().db;
  const [[workspace], report] = await Promise.all([
    database.select({
      timeZone: organisations.timeZone,
      lastXeroSync: organisations.lastSuccessfulSyncAt,
      edition: organisations.edition,
      oauthStatus: xeroConnections.status,
      legacyEnabled: providerConnections.enabled
    }).from(organisations)
      .leftJoin(xeroConnections, eq(xeroConnections.organisationId, organisations.id))
      .leftJoin(providerConnections, and(
        eq(providerConnections.organisationId, organisations.id),
        eq(providerConnections.provider, 'XERO')
      ))
      .where(eq(organisations.id, organisationId)).limit(1),
    new RecoveryReportRepository(database).report(organisationId, window, {
      limit: pageSize,
      offset
    })
  ]);
  if (workspace === undefined) throw new Error('Organisation not found');
  const xeroSyncHealth = getXeroSyncHealth({
    edition: workspace.edition,
    oauthStatus: workspace.oauthStatus,
    legacyEnabled: workspace.legacyEnabled === true,
    lastSuccessfulSyncAt: workspace.lastXeroSync
  }, now);

  return (
    <RecoveryReportsView
      report={report}
      days={days}
      page={page}
      pageSize={pageSize}
      hasNextPage={page < maximumPage && offset + pageSize < report.total}
      visibleLimit={RECOVERY_REPORT_MAX_OFFSET + pageSize}
      hasSyncHistory={workspace.lastXeroSync !== null || report.total > 0}
      lastXeroSync={formatLastXeroSync(workspace.lastXeroSync, workspace.timeZone)}
      xeroSyncHealth={xeroSyncHealth}
      timeZone={workspace.timeZone}
    />
  );
}
