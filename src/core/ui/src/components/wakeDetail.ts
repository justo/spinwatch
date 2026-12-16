// Recorded details also come from older databases. Keep the observation and
// its TXG number without repeating the internal confidence classification.
export function wakeDetail(detail: string, timedFlush = false): string {
	const text = detail.replace(/ · membership not verified(?= · Also wrote|$)/, '');
	return timedFlush ? text.replace(/ · writer capture incomplete$/, '') : text;
}
