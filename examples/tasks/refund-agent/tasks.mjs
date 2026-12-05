// JavaScript task module for examples/tasks/refund-agent/refund.cav.
//
// Usable directly with:
//   node kit/bin/caveat.mjs run --tasks examples/tasks/refund-agent/tasks.mjs \
//     --store /tmp/refund-store examples/tasks/refund-agent/refund.cav

export const agent = 'runner';

export function createMockPayments({
  shouldTimeout = () => false,
  shouldDecline = () => false,
  recordOnTimeout = false,
} = {}) {
  const byKey = new Map();
  let calls = 0;

  return {
    get calls() { return calls; },
    get ledger() { return new Map(byKey); },

    async refund({ order, amount, idempotencyKey, signal }) {
      calls += 1;
      if (byKey.has(idempotencyKey)) {
        return byKey.get(idempotencyKey);
      }
      const attempt = calls;
      if (shouldTimeout({ order, amount, idempotencyKey, attempt })) {
        if (recordOnTimeout) {
          byKey.set(idempotencyKey, {
            paid: true,
            declined: false,
            id: `re_${idempotencyKey}`,
            order,
            amount,
          });
        }
        // Stall until the runner's timeout/abort fires.
        await new Promise((resolve) => {
          if (signal?.aborted) return resolve();
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('payment provider timed out');
      }
      const declined = Boolean(shouldDecline({ order, amount, idempotencyKey, attempt }));
      const result = declined
        ? { paid: false, declined: true, id: null, order, amount }
        : { paid: true, declined: false, id: `re_${idempotencyKey}`, order, amount };
      byKey.set(idempotencyKey, result);
      return result;
    },

    async findByKey(idempotencyKey) {
      return byKey.get(idempotencyKey) ?? null;
    },
  };
}

export function createRefundTasks(payments, { attempts = 2, timeout = 5000 } = {}) {
  return [{
    agent: 'payments',
    answers: 'refund',
    start: 'refund_started',
    stop: 'refund_stopped',
    attempts,
    timeout,
    async perform(request, report) {
      if (!request.waiting()) return;
      const ticketGround = request.grounds.find(g => g.name.startsWith('tickets@'));
      const order = ticketGround?.note ?? `rev-${request.revision}`;
      const result = await payments.refund({
        order,
        amount: request.value,
        idempotencyKey: request.key,
        signal: request.signal,
      });
      if (result.declined) {
        await report('refund_failed', {});
        return;
      }
      await report('refunded', { receipt: result.id, amount: result.amount });
    },
    async lookup(request, report) {
      const found = await payments.findByKey(request.key);
      if (found?.paid) {
        await report('refunded', { receipt: found.id, amount: found.amount });
      }
    },
  }];
}

// Default CLI export when launched via `caveat run --tasks examples/tasks/refund-agent/tasks.mjs`.
export const tasks = createRefundTasks(createMockPayments());
