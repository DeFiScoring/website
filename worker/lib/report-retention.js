/** Days a stored report is kept (#234). The owner has set none, and undefined never means "for ever". */
export function retentionDays(env) {
  const v = env?.REPORT_RETENTION_DAYS;
  return /^[1-9]\d{0,3}$/.test(String(v ?? "")) ? Number(v) : undefined;
}
