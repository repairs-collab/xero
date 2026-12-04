import { sql } from 'drizzle-orm';

import type { Database } from '../connection.js';

export interface RecoveryReportRow {
  invoiceId: string;
  invoiceNumber: string;
  customerName: string | null;
  firstSmsDeliveredAt: Date;
  paidObservedAt: Date;
  deliveredSms: number;
}

export interface RecoveryReport {
  total: number;
  rows: RecoveryReportRow[];
}

type EncodedRow = Omit<RecoveryReportRow, 'firstSmsDeliveredAt' | 'paidObservedAt'> & {
  firstSmsDeliveredAt: string;
  paidObservedAt: string;
};

export const RECOVERY_REPORT_PAGE_LIMIT = 25;
export const RECOVERY_REPORT_MAX_OFFSET = 25_000;

export class RecoveryReportRepository {
  constructor(private readonly database: Database) {}

  /** Reports observed Xero status, not payment transactions or attribution. */
  async report(
    organisationId: string,
    range: { from: Date; before: Date },
    page?: { limit: number; offset: number }
  ): Promise<RecoveryReport> {
    const from = range.from.toISOString();
    const before = range.before.toISOString();
    const duration = range.before.getTime() - range.from.getTime();
    if (duration <= 0 || duration > 91 * 24 * 60 * 60 * 1_000) {
      throw new RangeError('Invalid recovery report window');
    }
    const limit = page?.limit ?? 0;
    const offset = page?.offset ?? 0;
    if (
      !Number.isInteger(limit) || limit < 0 || limit > RECOVERY_REPORT_PAGE_LIMIT ||
      !Number.isInteger(offset) || offset < 0 || offset > RECOVERY_REPORT_MAX_OFFSET
    ) {
      throw new RangeError('Invalid recovery report page');
    }

    // Scope both sides of every relationship: historical tables do not all have
    // composite tenant FKs. Find the first retained closure before applying the
    // requested range so an older paid invoice cannot re-enter in a later range.
    const result = await this.database.execute<{ total: number; rows: EncodedRow[] }>(sql`
      with paid_closures as (
        select i.organisation_id, i.id, i.invoice_number, i.contact_id,
          min(c.closed_at) as paid_observed_at
        from invoices i
        inner join invoice_chases c on c.organisation_id = i.organisation_id
          and c.invoice_id = i.id
          and c.status = 'CLOSED'
          and c.closed_reason = 'XERO_PAID'
          and c.closed_at is not null
        where i.organisation_id = ${organisationId}
          and i.type = 'ACCREC' and i.status = 'PAID' and i.amount_due = 0
        group by i.organisation_id, i.id, i.invoice_number, i.contact_id
        having min(c.closed_at) >= ${from}::timestamptz
          and min(c.closed_at) < ${before}::timestamptz
      ), matched as (
        select p.organisation_id, p.id, p.invoice_number, p.contact_id, p.paid_observed_at,
          min(a.response_received_at) as first_sms_delivered_at,
          count(distinct a.provider_message_id)::int as delivered_sms
        from paid_closures p
        inner join outbound_messages m on m.organisation_id = p.organisation_id
          and m.invoice_id = p.id and m.channel = 'SMS' and m.status = 'DELIVERED'
          and m.source in ('AUTOMATED_REMINDER', 'MANUAL_REMINDER', 'ESCALATION_SMS')
        inner join message_attempts a on a.organisation_id = m.organisation_id
          and a.outbound_message_id = m.id and a.provider = 'SINCH'
          and a.status = 'DELIVERED' and nullif(btrim(a.provider_message_id), '') is not null
          and a.request_dispatched_at <= a.response_received_at
          and a.response_received_at < p.paid_observed_at
        group by p.organisation_id, p.id, p.invoice_number, p.contact_id, p.paid_observed_at
      ), report_page as (
        select m.*, c.name as customer_name
        from matched m
        left join contacts c on c.organisation_id = m.organisation_id and c.id = m.contact_id
        order by m.paid_observed_at desc, m.id desc
        limit ${limit} offset ${offset}
      )
      select (select count(*)::int from matched) as total, coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'invoiceId', r.id, 'invoiceNumber', r.invoice_number,
            'customerName', r.customer_name, 'paidObservedAt', r.paid_observed_at,
            'firstSmsDeliveredAt', r.first_sms_delivered_at, 'deliveredSms', r.delivered_sms
          ) order by r.paid_observed_at desc, r.id desc
        ) from report_page r
      ), '[]'::jsonb) as rows
    `);
    const snapshot = result.rows[0];
    if (snapshot === undefined) {
      throw new Error('Recovery report query returned no result');
    }
    return {
      total: snapshot.total,
      rows: snapshot.rows.map((row) => ({
        ...row,
        firstSmsDeliveredAt: new Date(row.firstSmsDeliveredAt),
        paidObservedAt: new Date(row.paidObservedAt)
      }))
    };
  }
}
