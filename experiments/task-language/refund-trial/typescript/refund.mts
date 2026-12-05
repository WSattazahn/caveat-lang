import type { Session } from './refund-program.mjs';

export function reportRefund(session: Session, revision: number, amount: number) {
  return session.dispatch('refunded', { revision, amount, receipt: `synthetic-${amount}` }, { agent: 'payments' });
}
