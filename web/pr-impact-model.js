// Project a hypothetical finding onto the grounds captured at replay time.
// Same source names can occur in different chapters. The export gives each
// (role, name) pair one id, while the occurrence number is local to a chapter.
globalThis.PRImpact = Object.freeze({
  preview(data, sourceId, from, to) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || from > to) {
      throw new RangeError('Use an inclusive range of positive PR numbers.');
    }
    if (!data.sources.some(source => source.id === sourceId)) {
      throw new RangeError('Unknown ledger source.');
    }
    return data.rows.filter(row => row.pr >= from && row.pr <= to)
      .sort((left, right) => left.pr - right.pr)
      .map(row => {
        const ground = row.grounds.find(([id]) => id === sourceId);
        const against = row.against.find(([id]) => id === sourceId);
        if (ground && against) throw new Error('A reading cannot be both for and against a merge.');
        const status = ground ? 'affected' : against ? 'against' : 'absent';
        return { row, status, index: (ground ?? against)?.[1] ?? null };
      });
  }
});
