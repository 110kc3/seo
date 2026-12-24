export const MAX_READINGS = 60;

export function appendReadings(history, scores) {
  const next = {};
  for (const slug of Object.keys(scores).sort()) {
    const { checked, score, letter, check_set: checkSet } = scores[slug];
    const earlier = (Object.hasOwn(history, slug) ? history[slug] : []).filter((reading) => reading.date !== checked);
    next[slug] = [...earlier, { date: checked, score, letter, check_set: checkSet ?? 'v1' }]
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-MAX_READINGS);
  }
  return next;
}

export function historyJson(history) {
  const rows = Object.entries(history).map(([slug, readings]) => `${JSON.stringify(slug)}: ${JSON.stringify(readings)}`);
  return `{\n${rows.join(',\n')}\n}\n`;
}
