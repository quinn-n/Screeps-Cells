/**
 * Which structures a worker refills from. Shared by WorkerCreep._collectResource (the creep's
 * choice between withdrawing and harvesting) and the allocators (whether a room has energy to
 * withdraw), so the two can't disagree. A leaf module: no value imports of bot code.
 */

/**
 * Whether a worker can withdraw `resource` from `structure`: a storage, container or link
 * holding some of it. The engine's Store reads 0 for an absent resource.
 */
export function isWithdrawableStore(
	structure: AnyStructure,
	resource: ResourceConstant,
): boolean {
	const isRightType =
		structure.structureType === STRUCTURE_STORAGE ||
		structure.structureType === STRUCTURE_CONTAINER ||
		structure.structureType === STRUCTURE_LINK;

	return isRightType && structure.store[resource] !== 0;
}

/** Whether any of `structures` (a room's FIND_STRUCTURES) holds energy a worker can withdraw. */
export function hasWithdrawableEnergy(
	structures: readonly AnyStructure[],
): boolean {
	return structures.some((s) => isWithdrawableStore(s, RESOURCE_ENERGY));
}
