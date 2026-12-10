import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';

import { DashboardView } from '../src/components/dashboard-view.js';

describe('DashboardView', () => {
  it('shows action counts and labels paid-after-reminder without causal language', () => {
    const html = renderToStaticMarkup(
      createElement(DashboardView, {
        model: {
          overdueTotal: '$84,260',
          overdueCount: 42,
          awaitingApproval: 7,
          pausedCustomers: 3,
          openEscalations: 2,
          recoveryObservedCount: 12,
          lastXeroSync: '18 Sep 2026, 10:05 am',
          xeroSyncHealth: 'CURRENT',
          messagingHealthy: true,
          supportEmail: 'ap@motts.com.au',
          supportChatUrl: null
        }
      })
    );

    expect(html).toContain('$84,260');
    expect(html).toContain('Awaiting approval');
    expect(html).toContain('Today&#x27;s action ledger');
    expect(html).toContain('Review reminders');
    expect(html).toContain('Invoices marked paid after an SMS');
    expect(html).not.toContain('Recovered because of reminders');
    expect(html).toContain('Xero sync up to date');
    expect(html).toContain('AccountPulse messaging ready');
    expect(html).not.toContain('Sinch');
  });
});
