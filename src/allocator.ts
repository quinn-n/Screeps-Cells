import BaseAllocator from "./allocator.base";
import type { BaseCreep } from "./creep.base";

/**
 * Add a new deposit time to the source's history.
 * If the history is longer than HISTORY_LENGTH, remove the oldest entries.
 */
export function addSourceDepositTime(
	sourceId: Id<Source>,
	creep: BaseCreep,
	time: number,
) {
	const memory = Memory.allocator;
	if (memory._sourceDepositTimes[sourceId] === undefined) {
		memory._sourceDepositTimes[sourceId] = [];
	}

	const workParts = creep.body.filter((part) => part.type === WORK).length;
	const moveParts = creep.body.filter((part) => part.type === MOVE).length;
	// Can't describe a ratio without both part types; the record would only poison the curve
	if (workParts === 0 || moveParts === 0) {
		return;
	}
	// MOVE parts per WORK part, matching the move ratio used to generate harvester bodies
	const moveRatio = moveParts / workParts;

	memory._sourceDepositTimes[sourceId].unshift({
		time,
		moveRatio,
	});
	while (
		memory._sourceDepositTimes[sourceId].length > BaseAllocator.HISTORY_LENGTH
	) {
		memory._sourceDepositTimes[sourceId].pop();
	}
}
