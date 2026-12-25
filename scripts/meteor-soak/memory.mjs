// The soak's memory verdict, a pure function of the drain samples (memory after forced GCs,
// with the app idle), so that it can be tested on synthetic and recorded series
// (test/meteor-soak/memory.test.mjs).
//
// The question is whether memory is still growing, not whether it grew: caches warm up and
// level off in a healthy app, while a leak keeps growing to the end, steadily or late in the
// run. A metric fails when all three hold:
//
// - it is still rising at the end: each of the last two steps between drains exceeds the
//   metric's noise (heap 0.5 MiB, RSS 4 MiB); a single late jump after flat drains, or a level
//   reached two drains before the end, does not count;
// - it grew by more than a floor: heap max(4 MiB, 2%) from the first drain to the last; RSS the
//   median of the last third of the drains over the first third's, max(32 MiB, 8%);
// - its trend is steep: heap, the Theil-Sen slope over the whole window or over the last three
//   drains above 4 MiB/h (a steady leak, or a late one); RSS, which is noisy (tens of MiB
//   between drains on macOS), the whole-window slope above 16 MiB/h.
//
// Enforced with 5 drains or more over 20 minutes or more, all with a forced GC; otherwise the
// verdict is indicative.

const MiB = 1024 * 1024;
const HOUR = 3_600_000;

/** Theil-Sen slope (median of the pairwise slopes), in units per hour. */
export function theilSenPerHour(points) {
	const slopes = [];
	for (let a = 0; a < points.length; a++)
		for (let b = a + 1; b < points.length; b++)
			if (points[b].x !== points[a].x)
				slopes.push((points[b].y - points[a].y) / (points[b].x - points[a].x));
	if (slopes.length === 0) return 0;
	slopes.sort((p, q) => p - q);
	const mid = slopes.length / 2;
	const median = Number.isInteger(mid)
		? (slopes[mid - 1] + slopes[mid]) / 2
		: slopes[Math.floor(mid)];
	return median * HOUR;
}

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length / 2;
	return Number.isInteger(mid)
		? (sorted[mid - 1] + sorted[mid]) / 2
		: sorted[Math.floor(mid)];
};

const mib = (bytes) => (bytes / MiB).toFixed(1);

/** The last two steps between drains both exceed the noise: still rising at the end. */
function stillRising(points, noise) {
	const n = points.length;
	return (
		n >= 3 &&
		points[n - 1].y - points[n - 2].y > noise &&
		points[n - 2].y - points[n - 3].y > noise
	);
}

export function heapRising(series) {
	const points = series.map((d) => ({ x: d.atMs, y: d.heapUsed }));
	const slope = theilSenPerHour(points);
	const tailSlope = theilSenPerHour(points.slice(-3));
	const growth = points.at(-1).y - points[0].y;
	const growthFloor = Math.max(4 * MiB, points[0].y * 0.02);
	const rising = stillRising(points, 0.5 * MiB);
	const limit = 4 * MiB;
	return {
		rising:
			rising && growth > growthFloor && (slope > limit || tailSlope > limit),
		detail: `${mib(points[0].y)} -> ${mib(points.at(-1).y)} MiB; still rising at the end: ${rising ? "yes" : "no"}; growth ${mib(growth)} MiB (limit ${mib(growthFloor)}); slope ${mib(slope)} MiB/h, last three drains ${mib(tailSlope)} MiB/h (limit 4.0)`,
	};
}

export function rssRising(series) {
	const points = series.map((d) => ({ x: d.atMs, y: d.rss }));
	const slope = theilSenPerHour(points);
	const third = Math.max(1, Math.floor(points.length / 3));
	const levelGrowth =
		median(points.slice(-third).map((p) => p.y)) -
		median(points.slice(0, third).map((p) => p.y));
	const floor = Math.max(32 * MiB, points[0].y * 0.08);
	const rising = stillRising(points, 4 * MiB);
	return {
		rising: rising && levelGrowth > floor && slope > 16 * MiB,
		detail: `${mib(points[0].y)} -> ${mib(points.at(-1).y)} MiB; still rising at the end: ${rising ? "yes" : "no"}; last third over first third ${mib(levelGrowth)} MiB (limit ${mib(floor)}); slope ${mib(slope)} MiB/h (limit 16.0)`,
	};
}

/**
 * The verdict for the drains after the warm-up (the first one is the baseline). Returns
 * [{ name, ok, indicative, detail }].
 */
export function memoryVerdict(drains, { enforcedAfterMs = 20 * 60_000 } = {}) {
	// A drain within a minute of the previous one (the final drain right after the last
	// scheduled one) replaces it: a near-duplicate step would flatten the end of the trend.
	const series = [];
	for (const d of drains)
		if (series.length === 0 || d.atMs - series.at(-1).atMs >= 60_000)
			series.push(d);
		else series[series.length - 1] = d; // the later sample, at its own time
	if (series.length < 3)
		return [
			{
				name: "memory",
				ok: true,
				indicative: true,
				detail: `only ${series.length} drains after the warm-up: not assessed`,
			},
		];
	const spanMs = series.at(-1).atMs - series[0].atMs;
	const allGc = series.every((d) => d.gcRuns > 0);
	const indicative = spanMs < enforcedAfterMs || series.length < 5 || !allGc;
	const why = !allGc ? "no forced GC" : "needs 5 drains over 20 min";
	const suffix = `, ${series.length} drains over ${(spanMs / 60_000).toFixed(1)} min${indicative ? `, indicative only (${why})` : ""}`;
	const heap = heapRising(series);
	const rss = rssRising(series);
	return [
		{
			name: "memory heapUsed",
			ok: !heap.rising,
			indicative,
			detail: heap.detail + suffix,
		},
		{
			name: "memory rss",
			ok: !rss.rising,
			indicative,
			detail: rss.detail + suffix,
		},
	];
}
