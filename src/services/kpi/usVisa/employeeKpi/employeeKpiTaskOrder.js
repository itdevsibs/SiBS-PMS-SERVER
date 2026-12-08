// Canonical Employee KPI Task Order code. Accept the descriptive labels used
// by the PMS ledger, including underscore-delimited Task Order master codes.
// Never guess from a region label or choose the first of conflicting codes.
export function normalizeEmployeeKpiTaskOrder(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toUpperCase().replace(/_/g, ' ');
  const codes = new Set();
  for (const match of text.matchAll(/\bTO\s*(\d+)\b/g)) {
    const number = Number(match[1]);
    // Keep the resulting canonical code within the HTTP filter's 9-digit limit.
    if (!Number.isSafeInteger(number) || number < 1 || number > 999999999 || /^\.\d/.test(text.slice(match.index + match[0].length))) return null;
    codes.add(`TO${number}`);
  }
  return codes.size === 1 ? [...codes][0] : null;
}
