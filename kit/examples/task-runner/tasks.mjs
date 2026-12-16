// Trusted, caller-authored task code. No network, files, printer or external effects.
export const agent = 'runner';
export const tasks = [{
  agent: 'layout_calculator',
  answers: 'layout',
  start: 'layout_started',
  stop: 'layout_stopped',
  async perform(request, report) {
    if (!request.waiting()) return;
    if (!Number.isInteger(request.value) || request.value < 1 || request.value > 1000) {
      throw new Error('expected a whole label count from 1 to 1000');
    }
    // Four labels fit on one sheet. report stamps the revision, and Caveat
    // records this as an answer from the task, not as a new curator request.
    const sheets = Math.ceil(request.value / 4);
    const sent = await report('layout_counted', { sheets });
    if (!sent.handled || !sent.accepted || !sent.durable) {
      throw new Error('the calculated count was not durably accepted');
    }
  },
}];
