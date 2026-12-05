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
    get ledger() { return new Map([...byKey].map(([key, record]) => [key, { ...record }])); },

    async refund({ order, amount, idempotencyKey, signal }) {
      calls += 1;
      if (byKey.has(idempotencyKey)) {
        return { ...byKey.get(idempotencyKey) };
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
      return { ...result };
    },

    async findByKey(idempotencyKey) {
      const record = byKey.get(idempotencyKey);
      return record ? { ...record } : null;
    },
  };
}

const recordMismatch = 'Payment provider record does not match this refund report.';

function frozenOrder(request) {
  const tickets = request.grounds.filter(ground => ground.name.startsWith('tickets@'));
  if (tickets.length !== 1 || typeof tickets[0].note !== 'string' || !tickets[0].note.trim()) {
    throw new Error(recordMismatch);
  }
  return tickets[0].note;
}

function checkedRecord(value, order) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(recordMismatch);
  // Keep the candidate separate while awaiting the independent by-key lookup.
  // Every checked field in this example is a primitive value.
  const record = { ...value };
  const paid = record.paid === true && record.declined === false &&
    typeof record.id === 'string' && record.id.trim().length > 0;
  const declined = record.paid === false && record.declined === true && record.id === null;
  if ((!paid && !declined) || record.order !== order ||
      typeof record.amount !== 'number' || !Number.isFinite(record.amount)) {
    throw new Error(recordMismatch);
  }
  return record;
}

function reportRecord(record, approvedAmount, report) {
  // refund_failed has no amount field for Caveat to check at dispatch.
  if (record.declined && record.amount !== approvedAmount) throw new Error(recordMismatch);
  return record.declined
    ? report('refund_failed', {})
    : report('refunded', { receipt: record.id, amount: record.amount });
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
      const order = frozenOrder(request);
      const result = checkedRecord(await payments.refund({
        order,
        amount: request.value,
        idempotencyKey: request.key,
        signal: request.signal,
      }), order);
      // findByKey is the trusted provider read. The task's response alone does
      // not establish which receipt belongs to this runner-owned request key.
      const recorded = checkedRecord(await payments.findByKey(request.key), order);
      for (const field of ['paid', 'declined', 'id', 'amount']) {
        if (result[field] !== recorded[field]) throw new Error(recordMismatch);
      }
      // Caveat separately checks this reported amount against the frozen
      // approval. Matching provider records are not proof of an actual payment.
      await reportRecord(result, request.value, report);
    },
    async lookup(request, report) {
      const found = await payments.findByKey(request.key);
      if (found === null || found === undefined) return;
      await reportRecord(checkedRecord(found, frozenOrder(request)), request.value, report);
    },
  }];
}

// Default CLI export when launched via `caveat run --tasks examples/tasks/refund-agent/tasks.mjs`.
export const tasks = createRefundTasks(createMockPayments());
