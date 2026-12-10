export type RecoveryReportDays = 30 | 90;

export function recoveryReportWindow(now: Date, days: RecoveryReportDays = 30) {
  return {
    from: new Date(now.getTime() - days * 24 * 60 * 60 * 1_000),
    before: now
  };
}
