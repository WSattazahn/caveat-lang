// JavaScript task module for examples/tasks/selective-pipeline/pipeline.cav.
//
// Usable directly with:
//   node kit/bin/caveat.mjs run --tasks examples/tasks/selective-pipeline/tasks.mjs \
//     --store /tmp/pipeline-store examples/tasks/selective-pipeline/pipeline.cav

export const agent = 'runner';

export function createPipelineTasks(counts = { prices: 0, rates: 0, publish: 0 }) {
  return [
    {
      agent: 'price_cleaner',
      answers: 'clean_prices',
      start: 'clean_prices_started',
      stop: 'clean_prices_stopped',
      attempts: 2,
      timeout: 5000,
      async perform(request, report) {
        if (!request.waiting()) return;
        counts.prices += 1;
        const raw = request.grounds.find(g => g.name.startsWith('raw_prices@'));
        const batch = raw?.note ?? `p-${request.revision}`;
        await report('prices_cleaned', {
          normalized: Math.round(request.value),
          tag: `${batch}-clean`,
        });
      },
    },
    {
      agent: 'rate_cleaner',
      answers: 'clean_rates',
      start: 'clean_rates_started',
      stop: 'clean_rates_stopped',
      attempts: 2,
      timeout: 5000,
      async perform(request, report) {
        if (!request.waiting()) return;
        counts.rates += 1;
        const raw = request.grounds.find(g => g.name.startsWith('raw_rates@'));
        const batch = raw?.note ?? `r-${request.revision}`;
        await report('rates_cleaned', {
          normalized: Math.round(request.value),
          tag: `${batch}-clean`,
        });
      },
    },
    {
      agent: 'report_publisher',
      answers: 'publish_report',
      start: 'publish_started',
      stop: 'publish_stopped',
      attempts: 2,
      timeout: 5000,
      async perform(request, report) {
        if (!request.waiting()) return;
        counts.publish += 1;
        const priceGround = request.grounds.find(g => g.name.startsWith('cleaned_prices@'));
        const rateGround = request.grounds.find(g => g.name.startsWith('cleaned_rates@'));
        const rawPrice = request.grounds.find(g => g.name.startsWith('raw_prices@'));
        const rawRate = request.grounds.find(g => g.name.startsWith('raw_rates@'));
        const price = priceGround?.value ?? 0;
        const rateBps = rateGround?.value ?? 100;
        const total = Math.max(1, Math.round((price * rateBps) / 100));
        const reportId = `rep-${rawPrice?.note ?? 'p'}-${rawRate?.note ?? 'r'}`;
        await report('report_published', { total, report_id: reportId });
      },
    },
  ];
}

export const tasks = createPipelineTasks();
