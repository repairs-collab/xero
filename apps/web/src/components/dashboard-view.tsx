import {
  ArrowPathIcon,
  ArrowRightIcon,
  BanknotesIcon,
  CheckCircleIcon,
  ChatBubbleLeftRightIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  PauseIcon
} from '@heroicons/react/24/outline';
import Link from 'next/link';

import { xeroSyncHealthCopy, type XeroSyncHealth } from '../server/xero-sync-health.js';
import { KpiCard } from './kpi-card.js';

export interface DashboardModel {
  overdueTotal: string;
  overdueCount: number;
  awaitingApproval: number;
  pausedCustomers: number;
  openEscalations: number;
  recoveryObservedCount: number | null;
  lastXeroSync: string;
  xeroSyncHealth: XeroSyncHealth;
  messagingHealthy: boolean;
  supportEmail: string;
  supportChatUrl: string | null;
}

const StatusDot = ({ healthy }: { healthy: boolean }) => (
  <span aria-hidden="true" className={`status-dot ${healthy ? 'status-dot--ok' : 'status-dot--bad'}`} />
);

export function DashboardView({ model }: { model: DashboardModel }) {
  const xeroCurrent = model.xeroSyncHealth === 'CURRENT';
  const xeroHealth = xeroSyncHealthCopy[model.xeroSyncHealth];
  return (
    <div className="page-stack">
      <header className="page-heading page-heading--split">
        <div>
          <span className="eyebrow">Today&apos;s collection workspace</span>
          <h1>Overview</h1>
          <p>Keep receivables moving without losing the human touch.</p>
        </div>
        <div className="provider-health" aria-label="Connection health">
          <span><StatusDot healthy={xeroCurrent} />{xeroHealth.label}</span>
          <span><StatusDot healthy={model.messagingHealthy} />AccountPulse messaging {model.messagingHealthy ? 'ready' : 'needs attention'}</span>
        </div>
      </header>

      <section className="overview-ledger" aria-label="Collections overview">
        <aside className="summary-panel">
          <div className="section-heading">
            <span className="eyebrow">Collection snapshot</span>
            <h2>Current position</h2>
          </div>
          <div className="kpi-grid" aria-label="Collections summary">
            <KpiCard eyebrow="Total overdue" value={model.overdueTotal} detail={`${model.overdueCount} open invoices`} accent="blue" icon={<BanknotesIcon />} />
            <KpiCard eyebrow="Awaiting approval" value={String(model.awaitingApproval)} detail="Reminders ready to review" accent="amber" icon={<ClockIcon />} />
            <KpiCard eyebrow="Paused customers" value={String(model.pausedCustomers)} detail="Replies, disputes and promises" icon={<PauseIcon />} />
            <KpiCard eyebrow="Open escalations" value={String(model.openEscalations)} detail="Need a person to follow up" accent="amber" icon={<ExclamationTriangleIcon />} />
          </div>
        </aside>

        <article className="panel action-panel">
          <div className="panel__heading">
            <div>
              <span className="eyebrow">Today&apos;s action ledger</span>
              <h2>Keep today moving</h2>
              <p>Start with the highest-impact collection work.</p>
            </div>
            <Link href="/approvals" className="text-link">View all approvals</Link>
          </div>
          <div className="action-list">
            <Link className="action-row action-row--primary" href="/approvals">
              <span className="action-row__step">1</span>
              <span><strong>Review reminders</strong><small>Check exact message previews before they leave</small></span>
              <span className="action-row__count"><strong>{model.awaitingApproval}</strong><small>ready</small></span>
              <ArrowRightIcon aria-hidden="true" />
            </Link>
            <Link className="action-row" href="/escalations">
              <span className="action-row__step">2</span>
              <span><strong>Handle escalations</strong><small>Call or personally follow up 30-day accounts</small></span>
              <span className="action-row__count"><strong>{model.openEscalations}</strong><small>open</small></span>
              <ArrowRightIcon aria-hidden="true" />
            </Link>
            <Link className="action-row" href="/inbox">
              <span className="action-row__step">3</span>
              <span><strong>Resolve paused conversations</strong><small>Reply, record an arrangement, or resume chasing</small></span>
              <span className="action-row__count"><strong>{model.pausedCustomers}</strong><small>paused</small></span>
              <ArrowRightIcon aria-hidden="true" />
            </Link>
          </div>
        </article>

        <aside className="signal-column">
          <article className="panel performance-panel">
            <span className="eyebrow">Last 30 days</span>
            <div className="performance-heading">
              <CheckCircleIcon aria-hidden="true" />
              <div>
                <h2>Recovery</h2>
                <strong className="performance-value">
                  {model.recoveryObservedCount === null ? 'Not available' : model.recoveryObservedCount.toLocaleString('en-AU')}
                </strong>
                <small>Paid status observed after an SMS</small>
              </div>
            </div>
            <div className="signal-rule" aria-hidden="true"><span /><span /><span /></div>
            <p>Paid through SMS checkout: <strong>Not tracked</strong></p>
            <Link href="/reports" className="text-link recovery-report-link">View recovery reports</Link>
          </article>
          <article className="panel sync-panel">
            <span className="eyebrow">Latest sync</span>
            <div className="sync-note"><ArrowPathIcon aria-hidden="true" /><span>Last successful Xero sync<strong>{model.lastXeroSync}</strong></span></div>
          </article>
          <article className={`panel connection-panel ${xeroCurrent ? 'connection-panel--healthy' : 'connection-panel--attention'}`}>
            {xeroCurrent ? <CheckCircleIcon aria-hidden="true" /> : <ExclamationTriangleIcon aria-hidden="true" />}
            <div>
              <h2>{xeroHealth.label}</h2>
              <p>{xeroHealth.description}</p>
            </div>
          </article>
          <article className="panel support-panel">
            <ChatBubbleLeftRightIcon aria-hidden="true" />
            <div>
              <span className="eyebrow">Support</span>
              <h2>Need help with AccountPulse?</h2>
              <p>
                Sophie is our AI support assistant. You can always contact a
                person by email.
              </p>
              <div className="button-row">
                {model.supportChatUrl === null ? (
                  <span className="button" aria-disabled="true">
                    Sophie chat coming soon
                  </span>
                ) : (
                  <a
                    className="button button--primary"
                    href={model.supportChatUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Chat with Sophie
                  </a>
                )}
                <a className="button" href={`mailto:${model.supportEmail}`}>
                  Email support
                </a>
              </div>
            </div>
          </article>
        </aside>
      </section>
    </div>
  );
}
