#!/usr/bin/env python3
"""One-off private Motts report. PostgreSQL read-only, Xero GET for invoice confirmation."""
from decimal import Decimal, InvalidOperation
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

SQL = r"""
BEGIN READ ONLY;
SET LOCAL statement_timeout = '25s';
WITH scope AS (
  SELECT id, xero_organisation_id, last_successful_sync_at
  FROM organisations
  WHERE id = 'aa3a8a66-b94f-4be9-af27-7e1df8aa10de'
    AND edition = 'INTERNAL_LEGACY'
    AND name ILIKE '%Mott%Appliance%Repairs%'
), sent AS (
  SELECT m.invoice_id, m.id AS outbound_id, m.channel, a.provider_message_id,
         a.request_dispatched_at AS sent_at, st.stage_key,
         (COALESCE(a.status = 'DELIVERED', false) OR m.status = 'DELIVERED') AS delivered,
         (m.status = 'FAILED' OR a.status IN ('EXPIRED','FAILED','REJECTED')) AS failed_delivery,
         (m.status IN ('ACCEPTED','DELIVERED') OR a.status = 'DELIVERED') AS successful_send,
         CASE WHEN m.channel = 'SMS' AND ch.invoice_id = m.invoice_id AND st.origin = 'AUTOMATION' THEN
           (st.stage_key = 'daily-after-30' AND EXISTS (
             SELECT FROM sequence_stages d
             WHERE d.organisation_id = st.organisation_id
               AND d.sequence_version_id = st.sequence_version_id AND d.channel = 'SMS_DAILY'
           )) OR EXISTS (
             SELECT FROM sequence_stages f
             WHERE f.organisation_id = st.organisation_id
               AND f.sequence_version_id = st.sequence_version_id AND f.stage_key = st.stage_key
               AND f.channel = 'SMS'
               AND (lower(f.stage_key) IN ('final-warning','final-reminder','final')
                 OR (f.stage_key = 'twenty-one-days' AND f.offset_days = 21)
                 OR f.template ~* '^[[:space:]]*final[[:space:]]+(notice|warning|reminder)\y')
           )
           ELSE false END AS final_or_daily
  FROM scope s
  JOIN outbound_messages m ON m.organisation_id = s.id
  JOIN invoices i ON (i.organisation_id,i.id) = (m.organisation_id,m.invoice_id) AND i.type = 'ACCREC'
  JOIN message_attempts a ON (a.organisation_id,a.outbound_message_id) = (m.organisation_id,m.id)
  LEFT JOIN stage_instances st ON (st.organisation_id,st.id) = (m.organisation_id,m.stage_instance_id)
  LEFT JOIN invoice_chases ch ON (ch.organisation_id,ch.id) = (st.organisation_id,st.invoice_chase_id)
  WHERE m.source IN ('AUTOMATED_REMINDER','MANUAL_REMINDER','ESCALATION_SMS','XERO_EMAIL')
    AND a.request_dispatched_at IS NOT NULL
    AND ((m.channel = 'SMS' AND a.provider = 'SINCH'
            AND nullif(btrim(a.provider_message_id),'') IS NOT NULL)
      OR (m.channel = 'XERO_EMAIL' AND a.provider = 'XERO' AND m.status IN ('ACCEPTED','DELIVERED')))
), per_invoice AS (
  SELECT invoice_id,
    count(DISTINCT provider_message_id) FILTER (WHERE channel = 'SMS') AS sms_sent,
    count(DISTINCT provider_message_id) FILTER (WHERE channel = 'SMS' AND delivered) AS sms_delivered,
    count(DISTINCT provider_message_id) FILTER (WHERE channel = 'SMS' AND failed_delivery AND NOT delivered) AS sms_failed_or_expired,
    count(DISTINCT provider_message_id) FILTER (WHERE final_or_daily AND delivered) AS final_sms_sent,
    count(DISTINCT provider_message_id) FILTER (WHERE final_or_daily AND successful_send) AS final_accepted_or_delivered,
    count(DISTINCT outbound_id) FILTER (WHERE channel = 'XERO_EMAIL') AS email_sent,
    min(sent_at) FILTER (WHERE successful_send) AS first_reminder,
    min(sent_at) FILTER (WHERE final_or_daily AND delivered) AS first_final
  FROM sent GROUP BY invoice_id
), joined AS (
  SELECT i.id, i.xero_invoice_id, i.invoice_number, i.currency, i.total, i.status, i.amount_due, p.*,
      (SELECT min(ch.closed_at) FROM invoice_chases ch
       WHERE ch.organisation_id=s.id AND ch.invoice_id=i.id
         AND ch.status='CLOSED' AND ch.closed_reason='XERO_PAID' AND ch.closed_at >= p.first_final
      ) AS closed_paid
  FROM scope s
  JOIN invoices i ON i.organisation_id=s.id AND i.type='ACCREC'
  LEFT JOIN per_invoice p ON p.invoice_id=i.id
), eligible AS (
  SELECT * FROM joined WHERE status='PAID' AND amount_due=0 AND final_sms_sent>0
), output_rows AS (
  SELECT xero_invoice_id, invoice_number, currency, total::text AS invoice_total, sms_sent, sms_delivered,
    sms_failed_or_expired, final_sms_sent, email_sent,
    to_char(first_reminder AT TIME ZONE 'Australia/Sydney','YYYY-MM-DD"T"HH24:MI:SS') AS first_reminder_local,
    to_char(first_final AT TIME ZONE 'Australia/Sydney','YYYY-MM-DD"T"HH24:MI:SS') AS first_final_local,
    to_char(closed_paid AT TIME ZONE 'Australia/Sydney','YYYY-MM-DD"T"HH24:MI:SS') AS closed_paid_local,
    round((extract(epoch FROM (closed_paid - first_reminder))/86400)::numeric,8) AS elapsed_days,
    round((extract(epoch FROM (closed_paid - first_final))/86400)::numeric,8) AS elapsed_from_final_days,
    CASE WHEN closed_paid IS NOT NULL THEN 'Bill Chaser paid closure' END AS timing_source
  FROM eligible
)
SELECT json_build_object(
  'scope_count',(SELECT count(*) FROM scope),
  'xero_organisation_id',(SELECT xero_organisation_id FROM scope),
  'snapshot_local',to_char(transaction_timestamp() AT TIME ZONE 'Australia/Sydney','YYYY-MM-DD"T"HH24:MI:SS'),
  'last_xero_sync_local',(SELECT to_char(last_successful_sync_at AT TIME ZONE 'Australia/Sydney','YYYY-MM-DD"T"HH24:MI:SS') FROM scope),
  'counts',(SELECT json_build_object(
    'all_paid',count(*) FILTER (WHERE status='PAID' AND amount_due=0),
    'paid_without_any_written_reminder',count(*) FILTER (WHERE status='PAID' AND amount_due=0 AND sms_sent IS NULL),
    'paid_with_reminders_without_delivered_final',count(*) FILTER (WHERE status='PAID' AND amount_due=0 AND sms_sent IS NOT NULL AND final_sms_sent=0),
    'paid_with_accepted_final_but_no_delivery_receipt',count(*) FILTER (WHERE status='PAID' AND amount_due=0 AND final_accepted_or_delivered>0 AND final_sms_sent=0),
    'paid_with_final',count(*) FILTER (WHERE status='PAID' AND amount_due=0 AND final_sms_sent>0),
    'unpaid_with_final',count(*) FILTER (WHERE NOT (status='PAID' AND amount_due=0) AND final_sms_sent>0)
  ) FROM joined),
  'rows', COALESCE((SELECT json_agg(row_to_json(out) ORDER BY closed_paid_local DESC NULLS LAST,invoice_number) FROM output_rows out),'[]'::json)
);
ROLLBACK;
"""

ROOT = Path("/opt/bc5000")
DOCKER = ("/usr/bin/docker", "--host", "unix:///var/run/docker.sock")
UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
NODE_SOURCE = r"""
// Prepend a JSON-serialized `const REPORT_INPUT = { invoiceIds, xeroOrganisationId };`
// and pass to `docker exec -i bc5000-worker node --input-type=module -`.
// The trusted Xero organisation ID comes from the exact workspace record.
// This module emits one array only after every requested invoice has been verified.

const reportUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reportScopes = ['accounting.invoices', 'accounting.contacts.read', 'accounting.settings.read'];
const reportAccountingApi = 'https://api.xero.com/api.xro/2.0/';
const reportInvoiceTypes = new Set(['ACCREC', 'ACCPAY']);
const reportInvoiceStatuses = new Set(['DRAFT', 'SUBMITTED', 'DELETED', 'AUTHORISED', 'PAID', 'VOIDED']);

function reportRequire(condition) {
  if (!condition) throw new Error('Invoice report query rejected');
}

function reportId(value) {
  reportRequire(typeof value === 'string' && reportUuid.test(value));
  return value.toLowerCase();
}

async function reportJson(url, options) {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(12_000)
  });
  reportRequire(response.ok);
  return response.json();
}

function reportAmount(value, isRequired = false) {
  if (value === undefined || value === null) {
    reportRequire(!isRequired);
    return null;
  }
  reportRequire(typeof value === 'number' ||
    (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)));
  const amount = Number(value);
  reportRequire(Number.isFinite(amount));
  return amount;
}

async function reportInvoices(input) {
  reportRequire(input !== null && typeof input === 'object' &&
    Array.isArray(input.invoiceIds) && input.invoiceIds.length <= 240);
  const organisationId = reportId(input.xeroOrganisationId);
  const invoiceIds = input.invoiceIds.map(reportId);
  reportRequire(new Set(invoiceIds).size === invoiceIds.length);
  if (invoiceIds.length === 0) return [];

  const { clientId, clientSecret } = JSON.parse(process.env.XERO_API_CREDENTIALS ?? '');
  reportRequire(typeof clientId === 'string' && clientId.trim().length > 0 &&
    typeof clientSecret === 'string' && clientSecret.trim().length > 0);
  const issued = await reportJson('https://identity.xero.com/connect/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId.trim()}:${clientSecret.trim()}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: `grant_type=client_credentials&scope=${encodeURIComponent(reportScopes.join(' '))}`
  });
  reportRequire(typeof issued.access_token === 'string' && issued.access_token.length > 0 &&
    typeof issued.expires_in === 'number' && issued.expires_in > 0 && typeof issued.scope === 'string');
  const scopes = new Set(issued.scope.split(/\s+/));
  reportRequire(reportScopes.every((scope) => scopes.has(scope)));

  // Custom Connections are single-organisation and take no Xero-Tenant-Id header.
  const readOptions = {
    method: 'GET',
    headers: { Authorization: `Bearer ${issued.access_token}`, Accept: 'application/json' }
  };
  const { Organisations } = await reportJson(new URL('Organisation', reportAccountingApi), readOptions);
  reportRequire(Array.isArray(Organisations) && Organisations.length === 1 &&
    reportId(Organisations[0].OrganisationID) === organisationId);

  const rows = new Map();
  for (let start = 0; start < invoiceIds.length; start += 40) {
    const batch = new Set(invoiceIds.slice(start, start + 40));
    const url = new URL('Invoices', reportAccountingApi);
    url.searchParams.set('IDs', [...batch].join(','));
    url.searchParams.set('summaryOnly', 'true');
    const { Invoices } = await reportJson(url, readOptions);
    reportRequire(Array.isArray(Invoices) && Invoices.length === batch.size);
    for (const invoice of Invoices) {
      const id = reportId(invoice.InvoiceID);
      reportRequire(batch.delete(id) && reportInvoiceStatuses.has(invoice.Status) &&
        reportInvoiceTypes.has(invoice.Type) && typeof invoice.InvoiceNumber === 'string' &&
        typeof invoice.CurrencyCode === 'string' && /^[A-Z]{3}$/.test(invoice.CurrencyCode));
      rows.set(id, {
        InvoiceID: id,
        Status: invoice.Status,
        Type: invoice.Type,
        InvoiceNumber: invoice.InvoiceNumber,
        CurrencyCode: invoice.CurrencyCode,
        Total: reportAmount(invoice.Total, true),
        AmountPaid: reportAmount(invoice.AmountPaid),
        AmountDue: reportAmount(invoice.AmountDue),
        AmountCredited: reportAmount(invoice.AmountCredited)
      });
    }
    reportRequire(batch.size === 0);
  }
  return invoiceIds.map((id) => rows.get(id));
}

try {
  const invoices = await reportInvoices(REPORT_INPUT);
  process.stdout.write(`${JSON.stringify(invoices)}\n`);
} catch {
  // Never print raw responses, credentials, endpoints, or exception details.
  process.stderr.write('BILLCHASER_XERO_REPORT_QUERY_FAILED\n');
  process.exitCode = 1;
}
"""


def docker(*args, data=None, timeout=12):
    return subprocess.run(
        (*DOCKER, *args), input=data, capture_output=True, timeout=timeout, check=False
    )


def read_db():
    if Path.cwd().resolve(strict=True) != ROOT:
        raise ValueError("report directory mismatch")
    lock = os.open(ROOT / ".release.lock", os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(lock, "rb") as stream:
        deadline = time.monotonic() + 15
        while True:
            try:
                fcntl.flock(stream, fcntl.LOCK_SH | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise ValueError("release lock busy") from None
                time.sleep(0.5)
        outcome = docker(
            "exec", "-i", "bc5000-postgres", "sh", "-c",
            'exec psql -XqAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -',
            data=SQL.encode("utf-8"), timeout=30,
        )
    if outcome.returncode or not 0 < len(outcome.stdout) < 1_000_000:
        raise ValueError("production report query unavailable")
    report = json.loads(outcome.stdout)
    if report.get("scope_count") != 1 or not report.get("last_xero_sync_local"):
        raise ValueError("Motts workspace not verified")
    return report


def money(record, field):
    value = record.get(field)
    if value is None:
        return None
    amount = Decimal(str(value))
    if not amount.is_finite() or amount < 0:
        raise ValueError("invalid Xero amount")
    return str(amount)


def add_xero_values(report):
    if not NODE_SOURCE:
        raise ValueError("Xero read not installed in report producer")
    rows = report["rows"]
    tenant = report["xero_organisation_id"]
    requested = [row["xero_invoice_id"] for row in rows]
    if not UUID.fullmatch(tenant) or len(set(requested)) != len(rows) or len(rows) > 240:
        raise ValueError("unexpected Xero report request scope")
    if not requested:
        report["xero_valuation"] = "verified"
        return
    if any(not UUID.fullmatch(value) for value in requested):
        raise ValueError("invalid Xero invoice identifier")
    state = docker(
        "inspect", "--type", "container", "--format",
        "{{.Id}} {{.Config.Image}} {{.State.Health.Status}}", "bc5000-worker",
    )
    worker = re.fullmatch(
        rb"([a-f0-9]{64}) accountpulse-worker:[a-f0-9]{40} healthy",
        state.stdout.strip(),
    )
    if state.returncode or not worker:
        raise ValueError("healthy current worker unavailable")
    inputs = json.dumps({"invoiceIds": requested, "xeroOrganisationId": tenant})
    program = "const REPORT_INPUT = " + inputs + ";\n" + NODE_SOURCE
    outcome = docker(
        "exec", "-i", worker[1].decode("ascii"), "node", "--input-type=module", "-",
        data=program.encode("utf-8"), timeout=120,
    )
    if outcome.returncode or not 0 < len(outcome.stdout) < 500_000:
        raise ValueError("read-only Xero amounts unavailable")
    records = json.loads(outcome.stdout)
    confirmed = {record["InvoiceID"].lower(): record for record in records}
    if len(confirmed) != len(records) or set(confirmed) != {i.lower() for i in requested}:
        raise ValueError("Xero response did not match the report")
    valid_rows = []
    for row in rows:
        record = confirmed[row["xero_invoice_id"].lower()]
        if record["Status"] != "PAID" or record["Type"] != "ACCREC" or money(record, "AmountDue") is None:
            continue
        if Decimal(money(record, "AmountDue")) != 0:
            continue
        valid_rows.append(row | {
            "invoice_number": record["InvoiceNumber"],
            "currency": record["CurrencyCode"],
            "invoice_total": money(record, "Total"),
            "amount_paid": money(record, "AmountPaid"),
            "amount_credited": money(record, "AmountCredited"),
        })
    report["counts"]["excluded_after_xero_recheck"] = len(rows) - len(valid_rows)
    report["rows"] = valid_rows
    report["xero_valuation"] = "verified"


def main():
    report = read_db()
    try:
        add_xero_values(report)
    except (ValueError, KeyError, TypeError, InvalidOperation, OSError, subprocess.SubprocessError):
        report["xero_valuation"] = "unavailable"
    report.pop("xero_organisation_id", None)
    for row in report["rows"]:
        row.pop("xero_invoice_id", None)
    report["counts"]["paid_with_final"] = len(report["rows"])
    if any(not row["first_final_local"] for row in report["rows"]):
        raise ValueError("final-stage report failed reconciliation")
    json.dump(report, sys.stdout, ensure_ascii=True, separators=(",", ":"))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError):
        sys.stderr.write("BILLCHASER_REPORT_QUERY_UNAVAILABLE\n")
        raise SystemExit(1) from None
