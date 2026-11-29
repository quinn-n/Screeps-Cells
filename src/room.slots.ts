/**
 * Standing-slot math for sources and the controller, plus the heap caches the upgrader cap uses.
 *
 * Leaf module: it imports no bot code (game constants are read as globals), so it can never be
 * part of a runtime import cycle.
 *
 * Known approximations (documented, accepted):
 * - Own construction sites whose structureType is an obstacle type also block movement in the
 *   engine (movement.js), but are not excluded here, matching BaseAllocator.getHarvestingSlots.
 *   Excluding them is a human decision, not part of this module.
 * - Creeps never exclude a tile: they move, the tile doesn't.
 * - Callers key getCachedCount by the room's structure count, so a same-tick destroy + build or a
 *   rampart's isPublic toggle stays stale until the next count change or a global reset.
 */

/**
 * Range of upgradeController: the creep must be within 3 tiles (Chebyshev) of the controller
 * (engine src/game/creeps.js:947, `inRangeTo(target, 3)`). The engine exports no constant for it.
 */
export const UPGRADE_CONTROLLER_RANGE = 3;

/** Tolerance for floating point error when comparing slot usage */
export const SLOT_EPSILON = 1e-6;

/**
 * Whether a structure blocks movement: an OBSTACLE_OBJECT_TYPES type, or a rampart that is
 * neither mine nor public (engine movement.js).
 */
export function isObstacleStructure(structure: Structure): boolean {
	return (
		(OBSTACLE_OBJECT_TYPES as string[]).includes(structure.structureType) ||
		(structure.structureType === STRUCTURE_RAMPART &&
			!(structure as StructureRampart).my &&
			!(structure as StructureRampart).isPublic)
	);
}

/**
 * Count the tiles a creep can stand on to upgrade the controller: the Chebyshev box of radius
 * UPGRADE_CONTROLLER_RANGE around it, clamped to 1..48 (a non-NPC creep on x/y ∈ {0,49} is moved
 * to the neighbouring room, so it can't stay there to upgrade), minus the controller tile, walls,
 * obstacle structures, and source and mineral tiles. Uncached: one lookForAtArea, one
 * FIND_SOURCES and one FIND_MINERALS. At most 48 (7×7 − 1).
 */
export function countControllerSlots(
	room: Room,
	controller: StructureController,
	terrain: RoomTerrain,
): number {
	const { x, y } = controller.pos;
	const top = Math.max(y - UPGRADE_CONTROLLER_RANGE, 1);
	const left = Math.max(x - UPGRADE_CONTROLLER_RANGE, 1);
	const bottom = Math.min(y + UPGRADE_CONTROLLER_RANGE, 48);
	const right = Math.min(x + UPGRADE_CONTROLLER_RANGE, 48);
	const inBox = (pos: RoomPosition) =>
		pos.x >= left && pos.x <= right && pos.y >= top && pos.y <= bottom;

	// Packed y * 50 + x. Entries are { x, y, structure } (the engine sets no `type` field).
	const blocked = new Set<number>();
	for (const { x: sx, y: sy, structure } of room.lookForAtArea(
		LOOK_STRUCTURES,
		top,
		left,
		bottom,
		right,
		true,
	)) {
		if (isObstacleStructure(structure)) {
			blocked.add(sy * 50 + sx);
		}
	}
	for (const object of [
		...room.find(FIND_SOURCES),
		...room.find(FIND_MINERALS),
	]) {
		if (inBox(object.pos)) {
			blocked.add(object.pos.y * 50 + object.pos.x);
		}
	}

	let slots = 0;
	for (let tx = left; tx <= right; tx++) {
		for (let ty = top; ty <= bottom; ty++) {
			if (tx === x && ty === y) {
				continue;
			}
			if (terrain.get(tx, ty) === TERRAIN_MASK_WALL) {
				continue;
			}
			if (blocked.has(ty * 50 + tx)) {
				continue;
			}
			slots++;
		}
	}
	return slots;
}

/** One Room.Terrain per room name; terrain never changes, and a global reset starts it cold. */
const terrainCache = new Map<string, RoomTerrain>();

/** The room's terrain, fetched once per room per global (room.getTerrain() allocates). */
export function getCachedTerrain(room: Room): RoomTerrain {
	let terrain = terrainCache.get(room.name);
	if (terrain === undefined) {
		terrain = room.getTerrain();
		terrainCache.set(room.name, terrain);
	}
	return terrain;
}

/**
 * Derived counts keyed by object id (sources, controllers): bounded by the objects the bot has
 * seen this global, rebuilt on miss.
 */
const countCache = new Map<string, { version: number; value: number }>();

/** `compute()` once per (key, version); a new version for the key recomputes and replaces it. */
export function getCachedCount(
	key: string,
	version: number,
	compute: () => number,
): number {
	const hit = countCache.get(key);
	if (hit !== undefined && hit.version === version) {
		return hit.value;
	}
	const value = compute();
	countCache.set(key, { version, value });
	return value;
}

/**
 * Fraction of its time a refilling worker spends standing at a source, from 0 to 1.
 *
 * E = energy the worker spends per WORK part per tick on its job (BUILD_POWER for building,
 * REPAIR_POWER × REPAIR_COST for repairing). T_h = capacity / (W × HARVEST_POWER) ticks
 * harvesting, T_w = capacity / (W × E) ticks working, T_c = mean collection time:
 * occupancy = T_h / (max(T_c, T_h) + T_w).
 * Without usable history (non-finite or negative T_c, e.g. the mean of an empty list) it is
 * E / (E + HARVEST_POWER) (equivalently T_h / (T_h + T_w)), the value for T_c ≤ T_h and the
 * upper bound.
 * 0 when the creep can't harvest (no WORK or no capacity), E is not a positive finite number,
 * or the room has withdrawable energy (it refills from a store instead of a source).
 *
 * Known bias: T_c comes from Memory.allocator._collectionTimes, which every refilling worker
 * shares and which includes time spent queueing for a free tile, so it overstates the trip time.
 */
export function workerSlotOccupancy(
	workParts: number,
	capacity: number,
	collectionTime: number,
	hasWithdrawableEnergy: boolean,
	energyPerWorkPerTick: number,
): number {
	if (
		hasWithdrawableEnergy ||
		!(workParts > 0) ||
		!(capacity > 0) ||
		!(energyPerWorkPerTick > 0) ||
		!Number.isFinite(energyPerWorkPerTick)
	) {
		return 0;
	}
	const noHistory =
		energyPerWorkPerTick / (energyPerWorkPerTick + HARVEST_POWER);
	if (!Number.isFinite(collectionTime) || collectionTime < 0) {
		return noHistory;
	}
	const harvestTime = capacity / (workParts * HARVEST_POWER);
	const workTime = capacity / (workParts * energyPerWorkPerTick);
	const occupancy =
		harvestTime / (Math.max(collectionTime, harvestTime) + workTime);
	if (!Number.isFinite(occupancy)) {
		return noHistory;
	}
	return Math.min(1, Math.max(0, occupancy));
}

/**
 * Fraction of its time a refilling constructor spends standing at a source:
 * workerSlotOccupancy at E = BUILD_POWER, so T_b = capacity / (W × BUILD_POWER) ticks building
 * and the no-history value is BUILD_POWER / (BUILD_POWER + HARVEST_POWER).
 */
export function constructorSlotOccupancy(
	workParts: number,
	capacity: number,
	collectionTime: number,
	hasWithdrawableEnergy: boolean,
): number {
	return workerSlotOccupancy(
		workParts,
		capacity,
		collectionTime,
		hasWithdrawableEnergy,
		BUILD_POWER,
	);
}

/**
 * Upgrader cap from free source slots and controller slots, never below 1:
 * max(1, min(max(0, floor(S − H − C + SLOT_EPSILON)), K)).
 * @param sourceSlots (number) S: total harvesting slots over the room's sources
 * @param harvesterSlots (number) H: slots used by harvesters
 * @param refillingWorkerSlots (number) C: slots used by refilling workers (constructors and repairers)
 * @param controllerSlots (number) K: standable tiles in upgrade range of the controller
 */
export function upgraderCap(
	sourceSlots: number,
	harvesterSlots: number,
	refillingWorkerSlots: number,
	controllerSlots: number,
): number {
	const sourceSlotsLeft = Math.max(
		0,
		Math.floor(
			sourceSlots - harvesterSlots - refillingWorkerSlots + SLOT_EPSILON,
		),
	);
	const cap = Math.max(1, Math.min(sourceSlotsLeft, controllerSlots));
	// A NaN input would make `count >= cap` always false (unbounded spawning): fall back to 1.
	return Number.isNaN(cap) ? 1 : cap;
}
