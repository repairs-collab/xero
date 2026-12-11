import type { PlatformOrganisationDetail } from '@bc5000/db/web';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { getOrganisationDetail, getSubscriptionService } = vi.hoisted(() => ({
  getOrganisationDetail: vi.fn(),
  getSubscriptionService: vi.fn()
}));

vi.mock('../../../../server/platform-page-authorization.js', () => ({
  requirePlatformOwnerPage: () => Promise.resolve({ userId: 'owner-1' })
}));
vi.mock('../../../../server/platform-admin-service.js', () => ({
  getPlatformAdminService: () => ({ getOrganisationDetail })
}));
vi.mock('../../../../server/runtime.js', () => ({ getSubscriptionService }));
vi.mock('../actions.js', () => ({
  endTrialAction: vi.fn(),
  extendTrialAction: vi.fn(),
  reactivateOrganisationAction: vi.fn(),
  suspendOrganisationAction: vi.fn()
}));
vi.mock('../../sms/actions.js', () => ({ updateSmsAllowanceAction: vi.fn() }));
vi.mock('./user-actions.js', () => ({
  changeMemberRoleAction: vi.fn(),
  disableMemberAction: vi.fn(),
  inviteMemberAction: vi.fn(),
  resendInvitationAction: vi.fn()
}));
vi.mock('./direct-debit-actions.js', () => ({
  activateDirectDebitAction: vi.fn(),
  createDirectDebitSetupLinkAction: vi.fn(),
  reconcileLegacyDirectDebitAction: vi.fn()
}));

import PlatformOrganisationPage from './page.js';

const organisation: PlatformOrganisationDetail = {
  id: 'organisation-1',
  xeroOrganisationId: 'xero-1',
  name: 'Example Repairs',
  edition: 'INTERNAL_LEGACY',
  timeZone: 'Australia/Sydney',
  baseCurrency: 'AUD',
  platformStatus: 'ACTIVE',
  platformStatusVersion: 0,
  suspendedAt: null,
  suspensionReason: null,
  lastSuccessfulSyncAt: null,
  subscription: null,
  xero: null,
  smsNumber: null,
  smsUsage: {
    billingPeriodStart: null,
    billingPeriodEnd: null,
    includedParts: 1000,
    warningPercent: 80,
    committedParts: 0,
    reservedParts: 0,
    allowanceUpdatedAt: null
  },
  userSearchTerms: [],
  users: [],
  invitations: [],
  onboarding: null
};

const renderOrganisation = async (detail: PlatformOrganisationDetail) => {
  getOrganisationDetail.mockResolvedValue(detail);
  return renderToStaticMarkup(
    await PlatformOrganisationPage({
      params: Promise.resolve({ organisationId: detail.id }),
      searchParams: Promise.resolve({})
    })
  );
};

afterEach(() => {
  vi.resetAllMocks();
});

describe('platform organisation details', () => {
  it.each(['INTERNAL_LEGACY', 'SOLO'] as const)(
    'shows customer users for %s without a subscription',
    async (edition) => {
      getSubscriptionService.mockResolvedValue({
        getDirectDebitOwnerSnapshot: () =>
          Promise.reject(new Error('SUBSCRIPTION_NOT_FOUND'))
      });

      const markup = await renderOrganisation({ ...organisation, edition });

      expect(markup).toContain('Example Repairs');
      expect(markup).toContain('Customer users');
      expect(markup).toContain('Invite user');
      expect(markup).not.toContain('Australian direct debit');
    }
  );

  it('keeps direct debit operations visible for a Solo organisation with a subscription', async () => {
    const now = new Date('2026-12-11T00:00:00Z');
    getSubscriptionService.mockResolvedValue({
      getDirectDebitOwnerSnapshot: () => Promise.resolve({
        organisationId: organisation.id,
        billingCadence: 'MONTHLY',
        initialCardInvoiceId: 'in_example',
        initialCardPaymentSucceededAt: now,
        request: null,
        legacyReconciliation: null
      })
    });

    const markup = await renderOrganisation({
      ...organisation,
      edition: 'SOLO',
      subscription: {
        status: 'ACTIVE',
        planCode: 'SOLO_AU_1000',
        trialEndsAt: null,
        currentPeriodStart: now,
        currentPeriodEnd: new Date('2027-01-11T00:00:00Z'),
        updatedAt: now,
        lastStripeEventCreatedAt: now
      }
    });

    expect(markup).toContain('Australian direct debit');
    expect(markup).toContain('in_example');
  });
});
