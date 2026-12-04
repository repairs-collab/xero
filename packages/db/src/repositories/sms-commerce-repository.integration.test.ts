import { randomInt, randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDatabase, migrateDatabase } from '../client.js';
import {
  organisationOnboarding,
  organisations,
  lifecycleEmailOutbox,
  memberships,
  outboundMessages,
  replyNumberProvisioningRequests,
  smsAllowanceSettings,
  smsNumberPool,
  smsOverageStatements,
  smsUsageLedger,
  subscriptions,
  users
} from '../schema/index.js';
import { PostgresSmsCommerceRepository } from './sms-commerce-repository.js';

const client = createDatabase(
  process.env.DATABASE_URL ??
    'postgres://bc5000:bc5000@localhost:5432/bc5000'
);
let clockTime = new Date('2026-11-10T00:00:00.000Z');
const repository = new PostgresSmsCommerceRepository(client.db, { now: () => clockTime });
const periodStart = new Date('2026-11-01T00:00:00.000Z');
const periodEnd = new Date('2026-12-01T00:00:00.000Z');
const now = new Date('2026-11-10T00:00:00.000Z');

beforeAll(() => migrateDatabase(client.db));
afterAll(() => client.pool.end());

const seedPaidOrganisation = async (options: {
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;
  sinchSharedAccountId?: string;
} = {}) => {
  const organisationId = randomUUID();
  await client.db.insert(organisations).values({
    id: organisationId,
    xeroOrganisationId: randomUUID(),
    name: `SMS commerce ${organisationId}`,
    timeZone: 'Australia/Sydney',
    baseCurrency: 'AUD',
    edition: 'SOLO',
    sinchSharedAccountId: options.sinchSharedAccountId ?? null,
    sinchSharedAccountLinkedAt: options.sinchSharedAccountId === undefined ? null : now
  });
  await client.db.insert(subscriptions).values({
    organisationId,
    planCode: 'SOLO_AU_2000',
    status: 'ACTIVE',
    stripeProviderStatus: 'active',
    trustedStripeProviderStatus: 'active',
    stripeCustomerId: `cus_${organisationId}`,
    stripeSubscriptionId: `sub_${organisationId}`,
    currentPeriodStart: options.currentPeriodStart ?? periodStart,
    currentPeriodEnd: options.currentPeriodEnd ?? periodEnd
  });
  await client.db.insert(organisationOnboarding).values({ organisationId });
  return organisationId;
};

const seedPoolNumber = async (options: {
  verified?: boolean;
  createdAt?: Date;
  organisationId?: string;
  status?: 'AVAILABLE' | 'RESERVED' | 'READY';
} = {}) => {
  const e164Number = `+614${randomInt(10_000_000, 99_999_999)}`;
  const [number] = await client.db
    .insert(smsNumberPool)
    .values({
      e164Number,
      provider: 'SINCH',
      providerNumberId: randomUUID(),
      providerVerifiedAt: options.verified ? now : null,
      organisationId: options.organisationId,
      status: options.status ?? 'AVAILABLE',
      reservedAt: options.status === 'RESERVED' ? now : null,
      readyAt: options.status === 'READY' ? now : null,
      createdAt: options.createdAt
    })
    .returning({ id: smsNumberPool.id, e164Number: smsNumberPool.e164Number });
  if (number === undefined) throw new Error('number not created');
  return number;
};

const seedOutbound = async (organisationId: string) => {
  const [outbound] = await client.db
    .insert(outboundMessages)
    .values({
      organisationId,
      channel: 'SMS',
      source: 'MANUAL_REMINDER',
      recipientKey: '+61412345678',
      content: 'Please pay your invoice.',
      idempotencyKey: randomUUID()
    })
    .returning({ id: outboundMessages.id });
  if (outbound === undefined) throw new Error('outbound not created');
  return outbound.id;
};

const seedDueOverageStatement = async (input: {
  organisationId: string;
  billingPeriodStart: Date;
  billingPeriodEnd: Date;
}) => {
  await client.db
    .insert(smsAllowanceSettings)
    .values({
      organisationId: input.organisationId,
      includedParts: 1,
      warningPercent: 80,
      overageEnabled: true,
      overageCapCents: null,
      overageCentsPerPart: 11
    })
    .onConflictDoNothing({ target: smsAllowanceSettings.organisationId });
  const [statement] = await client.db
    .insert(smsOverageStatements)
    .values({
      organisationId: input.organisationId,
      stripeCustomerId: `cus_${input.organisationId}`,
      stripeSubscriptionId: `sub_${input.organisationId}`,
      billingPeriodStart: input.billingPeriodStart,
      billingPeriodEnd: input.billingPeriodEnd,
      committedParts: 2,
      includedParts: 1,
      billableParts: 1,
      unitCents: 11,
      subtotalCents: 11
    })
    .returning({ id: smsOverageStatements.id });
  if (statement === undefined) throw new Error('statement not created');
  return statement;
};

const seedCommittedPeriodUsage = async (input: {
  organisationId: string;
  billingPeriodStart: Date;
  billingPeriodEnd: Date;
  partCount: number;
}) => {
  const outboundMessageId = await seedOutbound(input.organisationId);
  await client.db.insert(smsUsageLedger).values([
    {
      organisationId: input.organisationId,
      billingPeriodStart: input.billingPeriodStart,
      billingPeriodEnd: input.billingPeriodEnd,
      outboundMessageId,
      source: 'MANUAL_REMINDER',
      entryType: 'RESERVE',
      partDelta: input.partCount,
      idempotencyKey: `${outboundMessageId}:reserve`,
      occurredAt: input.billingPeriodEnd
    },
    {
      organisationId: input.organisationId,
      billingPeriodStart: input.billingPeriodStart,
      billingPeriodEnd: input.billingPeriodEnd,
      outboundMessageId,
      source: 'MANUAL_REMINDER',
      entryType: 'COMMIT',
      partDelta: input.partCount,
      idempotencyKey: `${outboundMessageId}:commit`,
      occurredAt: input.billingPeriodEnd
    }
  ]);
};

describe('PostgresSmsCommerceRepository', () => {
  it('bills only committed pooled segments above the workspace allowance', async () => {
    const pooledPeriodStart = new Date('2027-01-01T00:00:00.000Z');
    const pooledPeriodEnd = new Date('2027-02-01T00:00:00.000Z');
    const pooledNow = new Date('2027-01-10T00:00:00.000Z');
    const pooledRepository = new PostgresSmsCommerceRepository(
      client.db,
      { now: () => pooledNow }
    );
    const sinchAccountId = `AP_${randomUUID()}`;
    const organisationId = await seedPaidOrganisation({
      sinchSharedAccountId: sinchAccountId,
      currentPeriodStart: pooledPeriodStart,
      currentPeriodEnd: pooledPeriodEnd
    });
    const otherOrganisationId = await seedPaidOrganisation({
      sinchSharedAccountId: `AP_${randomUUID()}`,
      currentPeriodStart: pooledPeriodStart,
      currentPeriodEnd: pooledPeriodEnd
    });
    await client.db.insert(smsUsageLedger).values({
      organisationId,
      billingPeriodStart: pooledPeriodStart,
      billingPeriodEnd: pooledPeriodEnd,
      source: 'MANUAL_REMINDER',
      entryType: 'ADJUST',
      partDelta: 999,
      idempotencyKey: 'previous-usage',
      occurredAt: pooledNow
    });
    const outboundMessageId = await seedOutbound(organisationId);
    const reservation = {
      organisationId,
      outboundMessageId,
      source: 'MANUAL_REMINDER' as const,
      partCount: 2,
      now: pooledNow
    };
    await expect(pooledRepository.reserveUsage(reservation)).resolves.toMatchObject({
      kind: 'reserved',
      sourceNumber: null,
      sinchAccountId,
      alreadyReserved: false
    });
    await expect(pooledRepository.reserveUsage(reservation)).resolves.toMatchObject({
      kind: 'reserved',
      sourceNumber: null,
      sinchAccountId,
      alreadyReserved: true
    });
    const statementQuery = () => client.db.query.smsOverageStatements.findFirst({
      where: (table, { eq }) => eq(table.organisationId, organisationId)
    });
    await expect(statementQuery()).resolves.toBeUndefined();
    await pooledRepository.commitUsage(organisationId, outboundMessageId, pooledNow);
    await pooledRepository.commitUsage(organisationId, outboundMessageId, pooledNow);

    await expect(pooledRepository.loadUsage(organisationId)).resolves.toMatchObject({
      includedParts: 1_000,
      committedParts: 1_001,
      reservedParts: 0,
      overageParts: 1,
      estimatedOverageCents: 11
    });
    await expect(pooledRepository.loadUsage(otherOrganisationId)).resolves.toMatchObject({
      includedParts: 1_000,
      committedParts: 0,
      overageParts: 0
    });
    await expect(statementQuery()).resolves.toMatchObject({
      organisationId,
      billableParts: 1,
      unitCents: 11,
      subtotalCents: 11,
      stripeCustomerId: `cus_${organisationId}`
    });
  });

  it('enforces the cancellation boundary and clears trust on old status-only writes', async () => {
    const organisationId = await seedPaidOrganisation();
    await client.db.update(subscriptions).set({ status: 'CANCEL_AT_PERIOD_END', stripeProviderStatus: 'active', currentPeriodEnd: now }).where(eq(subscriptions.organisationId, organisationId));
    await expect(client.db.query.subscriptions.findFirst({ where: (table, { eq }) => eq(table.organisationId, organisationId) })).resolves.toMatchObject({ status: 'CANCEL_AT_PERIOD_END', trustedStripeProviderStatus: 'active' });
    await seedPoolNumber({ verified: true, createdAt: new Date(-Date.now()) });
    clockTime = new Date(now.getTime() - 1);
    await expect(repository.reserveAvailableNumber(organisationId, clockTime)).resolves.toMatchObject({ status: 'RESERVED' });
    clockTime = now;
    await expect(repository.reserveAvailableNumber(organisationId, new Date(now.getTime() - 1))).rejects.toThrow('PAID_SUBSCRIPTION_REQUIRED');
    await client.db.update(subscriptions).set({ status: 'CANCEL_AT_PERIOD_END', currentPeriodEnd: periodEnd }).where(eq(subscriptions.organisationId, organisationId));
    await expect(client.db.query.subscriptions.findFirst({ where: (table, { eq }) => eq(table.organisationId, organisationId) })).resolves.toMatchObject({ status: 'INCOMPLETE', trustedStripeProviderStatus: null });
    await expect(repository.reserveAvailableNumber(organisationId, now)).rejects.toThrow('PAID_SUBSCRIPTION_REQUIRED');
  });

  it('does not mark a reserved number ready when the caller time predates the cutoff', async () => {
    const organisationId = await seedPaidOrganisation();
    const number = await seedPoolNumber({ verified: true, organisationId, status: 'RESERVED' });
    await client.db.update(subscriptions).set({ status: 'CANCEL_AT_PERIOD_END', stripeProviderStatus: 'active', currentPeriodEnd: now }).where(eq(subscriptions.organisationId, organisationId));
    clockTime = now;
    await expect(repository.markNumberReady(organisationId, number.id, new Date(now.getTime() - 1))).rejects.toThrow('PAID_SUBSCRIPTION_REQUIRED');
    await expect(client.db.query.smsNumberPool.findFirst({ where: (table, { eq }) => eq(table.id, number.id) })).resolves.toMatchObject({ status: 'RESERVED' });
  });

  it('does not mark a reserved number ready after a billing downgrade', async () => {
    const organisationId = await seedPaidOrganisation();
    const number = await seedPoolNumber({ verified: true, organisationId, status: 'RESERVED' });
    await client.db.update(subscriptions).set({ status: 'PAST_DUE' }).where(eq(subscriptions.organisationId, organisationId));
    await expect(repository.markNumberReady(organisationId, number.id, now)).rejects.toThrow('PAID_SUBSCRIPTION_REQUIRED');
    await expect(client.db.query.smsNumberPool.findFirst({ where: (table, { eq }) => eq(table.id, number.id) })).resolves.toMatchObject({ status: 'RESERVED' });
  });

  it('skips older unverified numbers and assigns a verified Sinch number', async () => {
    const organisationId = await seedPaidOrganisation();
    const earliest = -Date.now();
    const unverified = await seedPoolNumber({
      createdAt: new Date(earliest - 1_000)
    });
    const poolNumber = await seedPoolNumber({
      verified: true,
      createdAt: new Date(earliest)
    });
    const reserved = await repository.reserveAvailableNumber(
      organisationId,
      now
    );
    expect(reserved).toMatchObject({
      id: poolNumber.id,
      e164Number: poolNumber.e164Number,
      status: 'RESERVED'
    });
    await expect(
      client.db.query.smsNumberPool.findFirst({
        where: (table, { eq }) => eq(table.id, unverified.id)
      })
    ).resolves.toMatchObject({ status: 'AVAILABLE', organisationId: null });
    await repository.markNumberReady(organisationId, poolNumber.id, now);

    await expect(
      repository.findOrganisationIdByDestinationNumber(poolNumber.e164Number)
    ).resolves.toBe(organisationId);
    await expect(
      repository.reserveAvailableNumber(organisationId, now)
    ).resolves.toMatchObject({ id: poolNumber.id, status: 'READY' });
  });

  it('does not claim a pool number while manual provisioning is active', async () => {
    const organisationId = await seedPaidOrganisation();
    const poolNumber = await seedPoolNumber({ verified: true });
    await client.db.insert(replyNumberProvisioningRequests).values({
      organisationId,
      provider: 'SINCH',
      requestKey: `reply-number:${organisationId}:1`,
      attempt: 1,
      status: 'AWAITING_QUOTE',
      createdAt: now,
      updatedAt: now
    });

    await expect(
      repository.reserveAvailableNumber(organisationId, now)
    ).rejects.toThrow('SMS_NUMBER_PROVISIONING_REQUEST_ACTIVE');
    await expect(
      client.db.query.smsNumberPool.findFirst({
        where: (table, { eq }) => eq(table.id, poolNumber.id)
      })
    ).resolves.toMatchObject({ status: 'AVAILABLE', organisationId: null });
  });

  it('reserves and commits final rendered parts idempotently per tenant', async () => {
    const organisationId = await seedPaidOrganisation();
    await client.db.insert(smsAllowanceSettings).values({
      organisationId,
      includedParts: 1_000,
      warningPercent: 80,
      overageEnabled: false,
      overageCentsPerPart: 11
    });
    await seedPoolNumber({ verified: true, createdAt: new Date(-Date.now()) });
    const number = await repository.reserveAvailableNumber(organisationId, now);
    await repository.markNumberReady(organisationId, number.id, now);
    const outboundId = await seedOutbound(organisationId);

    await expect(
      repository.reserveUsage({
        organisationId,
        outboundMessageId: outboundId,
        source: 'MANUAL_REMINDER',
        partCount: 2,
        now
      })
    ).resolves.toMatchObject({ kind: 'reserved', alreadyReserved: false });
    await repository.commitUsage(organisationId, outboundId, now);
    await repository.commitUsage(organisationId, outboundId, now);
    await expect(repository.loadUsage(organisationId)).resolves.toMatchObject({
      committedParts: 2,
      reservedParts: 0,
      includedParts: 1_000
    });

    const blockedOutboundId = await seedOutbound(organisationId);
    await expect(
      repository.reserveUsage({
        organisationId,
        outboundMessageId: blockedOutboundId,
        source: 'MANUAL_REMINDER',
        partCount: 999,
        now
      })
    ).resolves.toEqual({
      kind: 'blocked',
      reason: 'SMS_ALLOWANCE_EXHAUSTED',
      projectedParts: 1_001
    });
  });

  it('queues one warning per monthly period only when committed usage crosses the threshold', async () => {
    const annualStart = new Date('2026-11-01T00:00:00.000Z');
    const annualEnd = new Date('2027-11-01T00:00:00.000Z');
    const organisationId = await seedPaidOrganisation({
      currentPeriodStart: annualStart,
      currentPeriodEnd: annualEnd
    });
    const administratorId = randomUUID();
    const administratorEmail = `sms-warning-${administratorId}@example.invalid`;
    await client.db.insert(users).values({
      id: administratorId,
      cognitoSubject: randomUUID(),
      email: administratorEmail,
      displayName: 'SMS Warning Administrator'
    });
    await client.db.insert(memberships).values({
      organisationId,
      userId: administratorId,
      role: 'ADMIN'
    });
    await client.db.insert(smsAllowanceSettings).values({
      organisationId,
      includedParts: 10,
      warningPercent: 80,
      overageEnabled: true,
      overageCapCents: null,
      overageCentsPerPart: 11
    });
    await seedPoolNumber({ verified: true, createdAt: new Date(-Date.now()) });
    const number = await repository.reserveAvailableNumber(organisationId, now);
    await repository.markNumberReady(organisationId, number.id, now);

    const releasedId = await seedOutbound(organisationId);
    await repository.reserveUsage({
      organisationId,
      outboundMessageId: releasedId,
      source: 'MANUAL_REMINDER',
      partCount: 8,
      now
    });
    await expect(
      client.db.select().from(lifecycleEmailOutbox)
        .where(eq(lifecycleEmailOutbox.organisationId, organisationId))
    ).resolves.toEqual([]);
    await repository.releaseUsage(organisationId, releasedId, now);
    await expect(
      client.db.select().from(lifecycleEmailOutbox)
        .where(eq(lifecycleEmailOutbox.organisationId, organisationId))
    ).resolves.toEqual([]);

    const firstPeriodId = await seedOutbound(organisationId);
    await repository.reserveUsage({
      organisationId,
      outboundMessageId: firstPeriodId,
      source: 'MANUAL_REMINDER',
      partCount: 8,
      now
    });
    await repository.commitUsage(organisationId, firstPeriodId, now);
    await repository.commitUsage(organisationId, firstPeriodId, now);

    const afterThresholdId = await seedOutbound(organisationId);
    await repository.reserveUsage({
      organisationId,
      outboundMessageId: afterThresholdId,
      source: 'MANUAL_REMINDER',
      partCount: 1,
      now
    });
    await repository.commitUsage(organisationId, afterThresholdId, now);

    const secondPeriodAt = new Date('2026-12-10T00:00:00.000Z');
    const secondPeriodId = await seedOutbound(organisationId);
    await repository.reserveUsage({
      organisationId,
      outboundMessageId: secondPeriodId,
      source: 'MANUAL_REMINDER',
      partCount: 8,
      now: secondPeriodAt
    });
    await repository.commitUsage(organisationId, secondPeriodId, secondPeriodAt);

    const warnings = (
      await client.db
        .select()
        .from(lifecycleEmailOutbox)
        .where(eq(lifecycleEmailOutbox.organisationId, organisationId))
    ).sort((left, right) => left.sourceId.localeCompare(right.sourceId));
    expect(warnings).toHaveLength(2);
    expect(warnings.map(({ recipient }) => recipient)).toEqual([
      administratorEmail,
      administratorEmail
    ]);
    expect(warnings.map(({ renderData }) => renderData)).toEqual([
      {
        organisationName: `SMS commerce ${organisationId}`,
        committedParts: 8,
        includedParts: 10,
        warningPercent: 80,
        billingPeriodEnd: '2026-12-01T00:00:00.000Z'
      },
      {
        organisationName: `SMS commerce ${organisationId}`,
        committedParts: 8,
        includedParts: 10,
        warningPercent: 80,
        billingPeriodEnd: '2027-01-01T00:00:00.000Z'
      }
    ]);
    expect(warnings.map(({ expiresAt }) => expiresAt)).toEqual([
      new Date('2026-12-01T00:00:00.000Z'),
      new Date('2027-01-01T00:00:00.000Z')
    ]);
    expect(warnings.every(({ template }) => template === 'SMS_USAGE_WARNING')).toBe(true);
    expect(warnings.every(({ idempotencyKey }) => !idempotencyKey.includes(administratorEmail))).toBe(true);
  });

  it('resets an annual subscription allowance on clamped monthly boundaries and retries idempotently', async () => {
    const annualStart = new Date('2027-01-31T00:00:00.000Z');
    const annualEnd = new Date('2028-01-31T00:00:00.000Z');
    const secondCycleStart = new Date('2027-02-28T00:00:00.000Z');
    const secondCycleEnd = new Date('2027-03-31T00:00:00.000Z');
    const organisationId = await seedPaidOrganisation({
      currentPeriodStart: annualStart,
      currentPeriodEnd: annualEnd
    });
    await client.db.insert(smsAllowanceSettings).values({
      organisationId,
      includedParts: 2,
      warningPercent: 80
    });
    await seedPoolNumber({
      verified: true,
      createdAt: new Date(-Date.now())
    });
    const number = await repository.reserveAvailableNumber(
      organisationId,
      annualStart
    );
    await repository.markNumberReady(organisationId, number.id, annualStart);

    const firstCycleOutbound = await seedOutbound(organisationId);
    await expect(
      repository.reserveUsage({
        organisationId,
        outboundMessageId: firstCycleOutbound,
        source: 'MANUAL_REMINDER',
        partCount: 2,
        now: new Date('2027-02-27T23:59:59.999Z')
      })
    ).resolves.toMatchObject({ kind: 'reserved', alreadyReserved: false });

    const secondCycleOutbound = await seedOutbound(organisationId);
    const secondCycleReservation = {
      organisationId,
      outboundMessageId: secondCycleOutbound,
      source: 'MANUAL_REMINDER' as const,
      partCount: 2,
      now: secondCycleStart
    };
    await expect(
      repository.reserveUsage(secondCycleReservation)
    ).resolves.toMatchObject({ kind: 'reserved', alreadyReserved: false });
    await expect(
      repository.reserveUsage(secondCycleReservation)
    ).resolves.toMatchObject({ kind: 'reserved', alreadyReserved: true });

    clockTime = secondCycleStart;
    await expect(repository.loadUsage(organisationId)).resolves.toMatchObject({
      billingPeriodStart: secondCycleStart,
      billingPeriodEnd: secondCycleEnd,
      reservedParts: 2,
      remainingParts: 0
    });
    clockTime = now;
  });

  it('allows approved 11-cent overage and records one idempotent period statement on commit', async () => {
    const organisationId = await seedPaidOrganisation();
    await client.db.insert(smsAllowanceSettings).values({
      organisationId,
      includedParts: 3,
      warningPercent: 80,
      overageEnabled: true,
      overageCapCents: null,
      overageCentsPerPart: 11
    });
    await seedPoolNumber({ verified: true, createdAt: new Date(-Date.now()) });
    const number = await repository.reserveAvailableNumber(organisationId, now);
    await repository.markNumberReady(organisationId, number.id, now);

    const firstOutboundId = await seedOutbound(organisationId);
    await expect(
      repository.reserveUsage({
        organisationId,
        outboundMessageId: firstOutboundId,
        source: 'MANUAL_REMINDER',
        partCount: 1,
        now
      })
    ).resolves.toMatchObject({ kind: 'reserved', alreadyReserved: false });

    const exactBoundaryOutboundId = await seedOutbound(organisationId);
    await expect(
      repository.reserveUsage({
        organisationId,
        outboundMessageId: exactBoundaryOutboundId,
        source: 'MANUAL_REMINDER',
        partCount: 2,
        now
      })
    ).resolves.toMatchObject({ kind: 'reserved', alreadyReserved: false });

    const crossingOutboundId = await seedOutbound(organisationId);
    await expect(
      repository.reserveUsage({
        organisationId,
        outboundMessageId: crossingOutboundId,
        source: 'MANUAL_REMINDER',
        partCount: 2,
        now
      })
    ).resolves.toMatchObject({ kind: 'reserved', alreadyReserved: false });
    await repository.commitUsage(organisationId, firstOutboundId, now);
    await repository.commitUsage(organisationId, exactBoundaryOutboundId, now);
    await repository.commitUsage(organisationId, crossingOutboundId, now);
    await repository.commitUsage(organisationId, crossingOutboundId, now);
    await expect(repository.loadUsage(organisationId)).resolves.toEqual({
      billingPeriodStart: periodStart,
      billingPeriodEnd: periodEnd,
      includedParts: 3,
      warningPercent: 80,
      committedParts: 5,
      reservedParts: 0,
      remainingParts: 0,
      overageParts: 2,
      overageEnabled: true,
      overageCentsPerPart: 11,
      estimatedOverageCents: 22
    });
    await expect(
      client.db
        .select()
        .from(smsOverageStatements)
        .where(eq(smsOverageStatements.organisationId, organisationId))
    ).resolves.toMatchObject([
      {
        billingPeriodStart: periodStart,
        billingPeriodEnd: periodEnd,
        committedParts: 5,
        includedParts: 3,
        billableParts: 2,
        unitCents: 11,
        subtotalCents: 22,
        stripeCustomerId: `cus_${organisationId}`,
        stripeSubscriptionId: `sub_${organisationId}`,
        status: 'OPEN',
        attemptCount: 0,
        stripeInvoiceItemId: null,
        stripeInvoiceId: null
      }
    ]);

    await expect(
      repository.claimDueOverageStatement(
        new Date('2026-11-30T23:59:59.999Z'),
        15 * 60 * 1_000
      )
    ).resolves.toBeNull();
    const firstClaim = await repository.claimDueOverageStatement(
      periodEnd,
      15 * 60 * 1_000
    );
    expect(firstClaim).toMatchObject({
      organisationId,
      status: 'PROCESSING',
      attemptCount: 1,
      billableParts: 2,
      subtotalCents: 22
    });
    if (firstClaim === null) throw new Error('statement not claimed');
    await repository.markOverageStatementFailed(
      firstClaim.id,
      'STRIPE_TEMPORARY_FAILURE',
      periodEnd
    );
    const retryClaim = await repository.claimDueOverageStatement(
      new Date(periodEnd.getTime() + 1),
      15 * 60 * 1_000
    );
    expect(retryClaim).toMatchObject({
      id: firstClaim.id,
      status: 'PROCESSING',
      attemptCount: 2
    });
    await repository.recordOverageInvoice(
      firstClaim.id,
      'in_sms_overage',
      periodEnd
    );
    await repository.recordOverageInvoiceItem(
      firstClaim.id,
      'ii_sms_overage',
      periodEnd
    );
    await repository.markOverageStatementInvoiced(
      firstClaim.id,
      periodEnd
    );
    await expect(
      client.db.query.smsOverageStatements.findFirst({
        where: (table, { eq }) => eq(table.id, firstClaim.id)
      })
    ).resolves.toMatchObject({
      status: 'INVOICED',
      stripeInvoiceItemId: 'ii_sms_overage',
      stripeInvoiceId: 'in_sms_overage',
      attemptCount: 2,
      lastErrorCode: null
    });
  });

  it('skips a due statement with active reservations so a later tenant can be invoiced', async () => {
    const blockedOrganisationId = await seedPaidOrganisation();
    const readyOrganisationId = await seedPaidOrganisation();
    const blockedPeriodStart = new Date('2026-10-01T00:00:00.000Z');
    const blockedPeriodEnd = new Date('2026-11-01T00:00:00.000Z');
    const readyPeriodStart = new Date('2026-11-01T00:00:00.000Z');
    const readyPeriodEnd = new Date('2026-12-01T00:00:00.000Z');

    const blockedStatement = await seedDueOverageStatement({
      organisationId: blockedOrganisationId,
      billingPeriodStart: blockedPeriodStart,
      billingPeriodEnd: blockedPeriodEnd
    });

    await seedCommittedPeriodUsage({
      organisationId: blockedOrganisationId,
      billingPeriodStart: blockedPeriodStart,
      billingPeriodEnd: blockedPeriodEnd,
      partCount: 2
    });
    const blockedReservedOutboundId = await seedOutbound(
      blockedOrganisationId
    );
    await client.db.insert(smsUsageLedger).values({
      organisationId: blockedOrganisationId,
      billingPeriodStart: blockedPeriodStart,
      billingPeriodEnd: blockedPeriodEnd,
      outboundMessageId: blockedReservedOutboundId,
      source: 'MANUAL_REMINDER',
      entryType: 'RESERVE',
      partDelta: 1,
      idempotencyKey: `${blockedReservedOutboundId}:reserve`,
      occurredAt: blockedPeriodEnd
    });

    const readyStatement = await seedDueOverageStatement({
      organisationId: readyOrganisationId,
      billingPeriodStart: readyPeriodStart,
      billingPeriodEnd: readyPeriodEnd
    });

    await seedCommittedPeriodUsage({
      organisationId: readyOrganisationId,
      billingPeriodStart: readyPeriodStart,
      billingPeriodEnd: readyPeriodEnd,
      partCount: 2
    });

    await expect(
      repository.claimDueOverageStatement(
        readyPeriodEnd,
        15 * 60 * 1_000
      )
    ).resolves.toMatchObject({
      id: readyStatement.id,
      organisationId: readyOrganisationId,
      status: 'PROCESSING',
      attemptCount: 1
    });
    await expect(
      client.db.query.smsOverageStatements.findFirst({
        where: (table, { eq }) => eq(table.id, blockedStatement.id)
      })
    ).resolves.toMatchObject({ status: 'OPEN', attemptCount: 0 });
  });

  it('skips a due statement whose allowance period is locked by an in-flight send', async () => {
    const blockedOrganisationId = await seedPaidOrganisation();
    const readyOrganisationId = await seedPaidOrganisation();
    const blockedPeriodStart = new Date('2026-08-01T00:00:00.000Z');
    const blockedPeriodEnd = new Date('2026-09-01T00:00:00.000Z');
    const readyPeriodStart = new Date('2026-09-01T00:00:00.000Z');
    const readyPeriodEnd = new Date('2026-10-01T00:00:00.000Z');
    const blockedStatement = await seedDueOverageStatement({
      organisationId: blockedOrganisationId,
      billingPeriodStart: blockedPeriodStart,
      billingPeriodEnd: blockedPeriodEnd
    });
    const readyStatement = await seedDueOverageStatement({
      organisationId: readyOrganisationId,
      billingPeriodStart: readyPeriodStart,
      billingPeriodEnd: readyPeriodEnd
    });
    const blockedOutboundMessageId = await seedOutbound(blockedOrganisationId);
    const lockHeld = Promise.withResolvers<void>();
    const releaseLock = Promise.withResolvers<void>();
    const inFlightSend = client.db.transaction(async (transaction) => {
      await transaction
        .select({ organisationId: smsAllowanceSettings.organisationId })
        .from(smsAllowanceSettings)
        .where(
          eq(smsAllowanceSettings.organisationId, blockedOrganisationId)
        )
        .for('update');
      await transaction.insert(smsUsageLedger).values({
        organisationId: blockedOrganisationId,
        billingPeriodStart: blockedPeriodStart,
        billingPeriodEnd: blockedPeriodEnd,
        outboundMessageId: blockedOutboundMessageId,
        source: 'MANUAL_REMINDER',
        entryType: 'RESERVE',
        partDelta: 1,
        idempotencyKey: `${blockedOutboundMessageId}:reserve`,
        occurredAt: blockedPeriodEnd
      });
      lockHeld.resolve();
      await releaseLock.promise;
    });

    await Promise.race([
      lockHeld.promise,
      inFlightSend.then(() => {
        throw new Error('in-flight send completed before claim');
      })
    ]);
    try {
      await expect(
        repository.claimDueOverageStatement(
          periodEnd,
          15 * 60 * 1_000
        )
      ).resolves.toMatchObject({
        id: readyStatement.id,
        organisationId: readyOrganisationId,
        status: 'PROCESSING',
        attemptCount: 1
      });
      await expect(
        client.db.query.smsOverageStatements.findFirst({
          where: (table, { eq }) => eq(table.id, blockedStatement.id)
        })
      ).resolves.toMatchObject({ status: 'OPEN', attemptCount: 0 });
    } finally {
      releaseLock.resolve();
      await inFlightSend;
    }
  });

  it('allows an idempotent retry of an approved over-limit reservation', async () => {
    const organisationId = await seedPaidOrganisation();
    await client.db.insert(smsAllowanceSettings).values({
      organisationId,
      includedParts: 2,
      warningPercent: 80,
      overageEnabled: true,
      overageCapCents: null,
      overageCentsPerPart: 11
    });
    await seedPoolNumber({ verified: true, createdAt: new Date(-Date.now()) });
    const number = await repository.reserveAvailableNumber(organisationId, now);
    await repository.markNumberReady(organisationId, number.id, now);
    const outboundMessageId = await seedOutbound(organisationId);
    await client.db.insert(smsUsageLedger).values({
      organisationId,
      billingPeriodStart: periodStart,
      billingPeriodEnd: periodEnd,
      outboundMessageId,
      source: 'MANUAL_REMINDER',
      entryType: 'RESERVE',
      partDelta: 3,
      idempotencyKey: `${outboundMessageId}:reserve`,
      occurredAt: now
    });

    await expect(
      repository.reserveUsage({
        organisationId,
        outboundMessageId,
        source: 'MANUAL_REMINDER',
        partCount: 3,
        now
      })
    ).resolves.toMatchObject({ kind: 'reserved', alreadyReserved: true });
    await expect(
      client.db
        .select()
        .from(smsUsageLedger)
        .where(eq(smsUsageLedger.outboundMessageId, outboundMessageId))
    ).resolves.toHaveLength(1);
  });

  it('never creates an overage statement for a released reservation', async () => {
    const organisationId = await seedPaidOrganisation();
    await client.db.insert(smsAllowanceSettings).values({
      organisationId,
      includedParts: 1,
      warningPercent: 80,
      overageEnabled: true,
      overageCapCents: null,
      overageCentsPerPart: 11
    });
    await seedPoolNumber({ verified: true, createdAt: new Date(-Date.now()) });
    const number = await repository.reserveAvailableNumber(organisationId, now);
    await repository.markNumberReady(organisationId, number.id, now);
    const outboundMessageId = await seedOutbound(organisationId);

    await expect(
      repository.reserveUsage({
        organisationId,
        outboundMessageId,
        source: 'MANUAL_REMINDER',
        partCount: 2,
        now
      })
    ).resolves.toMatchObject({ kind: 'reserved' });
    await repository.releaseUsage(organisationId, outboundMessageId, now);
    await repository.releaseUsage(organisationId, outboundMessageId, now);

    await expect(
      client.db
        .select()
        .from(smsOverageStatements)
        .where(eq(smsOverageStatements.organisationId, organisationId))
    ).resolves.toEqual([]);
    await expect(repository.loadUsage(organisationId)).resolves.toMatchObject({
      committedParts: 0,
      reservedParts: 0,
      overageParts: 0,
      estimatedOverageCents: 0
    });
  });

  it('fails closed when the organisation already has an unverified reservation', async () => {
    const organisationId = await seedPaidOrganisation();
    await seedPoolNumber({ organisationId, status: 'RESERVED' });

    await expect(
      repository.reserveAvailableNumber(organisationId, now)
    ).rejects.toThrow('SMS_NUMBER_NOT_VERIFIED');
  });

  it('does not promote an unverified reserved number', async () => {
    const organisationId = await seedPaidOrganisation();
    const number = await seedPoolNumber({
      organisationId,
      status: 'RESERVED'
    });

    await expect(
      repository.markNumberReady(organisationId, number.id, now)
    ).rejects.toThrow('SMS_NUMBER_NOT_VERIFIED');
  });

  it('preserves same-customer verification during cooling and permits safe reactivation', async () => {
    const organisationId = await seedPaidOrganisation();
    const number = await seedPoolNumber({
      verified: true,
      organisationId,
      status: 'READY'
    });
    await repository.quarantineNumber(
      organisationId,
      new Date('2026-12-10T00:00:00.000Z'),
      now
    );

    await expect(
      client.db.query.smsNumberPool.findFirst({
        where: (table, { eq }) => eq(table.id, number.id)
      })
    ).resolves.toMatchObject({
      status: 'QUARANTINED',
      organisationId,
      providerVerifiedAt: now
    });
    await expect(
      repository.findOrganisationIdByDestinationNumber(number.e164Number)
    ).resolves.toBe(organisationId);
    await expect(
      repository.reserveAvailableNumber(organisationId, now)
    ).resolves.toMatchObject({ id: number.id, status: 'RESERVED' });
    await expect(
      repository.markNumberReady(organisationId, number.id, now)
    ).resolves.toBeUndefined();
  });
});
