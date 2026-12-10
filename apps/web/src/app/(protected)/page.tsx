import { headers } from 'next/headers';

import { authorise } from '@bc5000/auth';
import { DashboardRepository, RecoveryReportRepository } from '@bc5000/db/web';

import { DashboardView } from '../../components/dashboard-view.js';
import { getDatabaseClient, requireWebSession } from '../../server/runtime.js';
import { legalIdentity } from '../../server/legal-content.js';
import { recoveryReportWindow } from '../../server/recovery-report-window.js';
import { formatLastXeroSync, getXeroSyncHealth } from '../../server/xero-sync-health.js';

const money = (amount: string, currency: string) => new Intl.NumberFormat('en-AU', { style: 'currency', currency, maximumFractionDigits: 0 }).format(Number(amount));

export default async function OverviewPage() {
  const session = await requireWebSession(new Request('http://localhost/', { headers: await headers() }));
  const organisationId = session.memberships[0]?.organisationId;
  if (organisationId === undefined) throw new Error('No active organisation membership');
  authorise(session, 'outbox.read', organisationId);
  const now = new Date();
  const database = getDatabaseClient().db;
  const [snapshot, recovery] = await Promise.all([
    new DashboardRepository(database).snapshot(
      organisationId,
      new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(now)
    ),
    new RecoveryReportRepository(database).report(organisationId, recoveryReportWindow(now))
  ]);
  const xeroSyncHealth = getXeroSyncHealth(
    {
      edition: snapshot.edition,
      oauthStatus: snapshot.xeroOAuthStatus,
      legacyEnabled: snapshot.legacyXeroEnabled,
      lastSuccessfulSyncAt: snapshot.lastXeroSync
    },
    now
  );
  const support = legalIdentity();
  return (
    <DashboardView model={{
      ...snapshot,
      overdueTotal: money(snapshot.overdueTotal, snapshot.baseCurrency),
      recoveryObservedCount: snapshot.lastXeroSync === null && recovery.total === 0
        ? null
        : recovery.total,
      lastXeroSync: formatLastXeroSync(snapshot.lastXeroSync, snapshot.timeZone),
      xeroSyncHealth,
      supportEmail: support.supportEmail,
      supportChatUrl: support.supportChatUrl
    }} />
  );
}
