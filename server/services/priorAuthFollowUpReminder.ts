/**
 * Morning reminder for prior authorization requests that are due a follow-up.
 *
 * The email says how many requests are waiting and with which payers. It
 * names no patient: the list with names is in the app, behind sign-in.
 */

export interface DueRequest {
  payerName: string | null;
  status: string;
  /** Days past the follow-up date; null when the request has no follow-up date. */
  daysOverdue: number | null;
}

export interface FollowUpReminder {
  subject: string;
  html: string;
  text: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function dueLabel(daysOverdue: number | null): string {
  if (daysOverdue === null) return 'No follow-up date set';
  if (daysOverdue <= 0) return 'Due today';
  return `${daysOverdue} day${daysOverdue === 1 ? '' : 's'} overdue`;
}

/** The reminder for one practice, or null when nothing is due. */
export function buildFollowUpReminder(due: DueRequest[], practiceName: string | null): FollowUpReminder | null {
  if (due.length === 0) return null;
  const name = practiceName?.trim() || 'Your practice';
  const count = due.length;
  const subject = `${count} prior authorization request${count === 1 ? '' : 's'} to follow up — ${name}`;

  // One line per payer and due state, with a count.
  const groups = new Map<string, { payer: string; label: string; waitingOnPractice: boolean; count: number; worst: number }>();
  for (const item of due) {
    const payer = item.payerName?.trim() || 'Payer not recorded';
    const label = dueLabel(item.daysOverdue);
    const waitingOnPractice = item.status === 'pending_info';
    const key = `${payer}|${label}|${waitingOnPractice}`;
    const group = groups.get(key) ?? { payer, label, waitingOnPractice, count: 0, worst: item.daysOverdue ?? Number.MAX_SAFE_INTEGER };
    group.count += 1;
    groups.set(key, group);
  }
  const lines = Array.from(groups.values()).sort((a, b) => b.worst - a.worst);

  const rowsHtml = lines
    .map(
      (g) => `
        <tr>
          <td style="padding:10px;border-bottom:1px solid #e2e8f0;">${escapeHtml(g.payer)}</td>
          <td style="padding:10px;border-bottom:1px solid #e2e8f0;">${g.count}</td>
          <td style="padding:10px;border-bottom:1px solid #e2e8f0;">${escapeHtml(g.label)}${g.waitingOnPractice ? ' · payer asked for more information' : ''}</td>
        </tr>`,
    )
    .join('');

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;padding:20px;color:#0f172a;">
      <h2 style="margin:0 0 4px 0;">Prior authorization follow-ups</h2>
      <p style="margin:0 0 16px 0;color:#475569;">${escapeHtml(name)}</p>
      <p>${count} request${count === 1 ? ' is' : 's are'} waiting on a payer and due a follow-up. Open Prior Authorizations in TherapyBill AI to see which patients and to record what the payer says.</p>
      <table style="width:100%;font-size:14px;border-collapse:collapse;">
        <thead>
          <tr style="background:#f8fafc;">
            <th style="padding:10px;text-align:left;">Payer</th>
            <th style="padding:10px;text-align:left;">Requests</th>
            <th style="padding:10px;text-align:left;">Status</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <p style="font-size:11px;color:#94a3b8;margin-top:16px;">Automated reminder from TherapyBill AI. Patient details are not included in this email.</p>
    </div>`;

  const text = [
    `${count} prior authorization request${count === 1 ? ' is' : 's are'} due a follow-up at ${name}.`,
    ...lines.map((g) => `${g.payer}: ${g.count} — ${g.label}${g.waitingOnPractice ? ' (payer asked for more information)' : ''}`),
    'Open Prior Authorizations in TherapyBill AI for the list.',
  ].join('\n');

  return { subject, html, text };
}
