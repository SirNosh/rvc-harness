// Returns the median of a non-empty array of numbers.
function median(values) {
	const sorted = [...values].sort();
	return sorted[Math.floor(sorted.length / 2)];
}

module.exports = { median };
