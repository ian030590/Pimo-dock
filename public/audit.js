export const taipeiDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit'
});

export async function recentAudit(api, known, firstVisibleSeq) {
  const first = await api('/api/audit');
  const rows = [...first];
  let page = first;
  while (page.length === 100) {
    const last = page.at(-1);
    if (known.has(last.seq)) break;
    if (firstVisibleSeq == null || last.seq <= firstVisibleSeq) break;
    page = await api('/api/audit?before=' + last.seq);
    rows.push(...page);
  }
  return { first, rows };
}
