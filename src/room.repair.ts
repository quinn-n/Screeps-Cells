/**
 * Repair policy: which structures need repair, how urgently, to what goal, and how much work is
 * left in a room. Shared by the repairer allocator and WorkerCreep's repairing task, so the two
 * can't disagree about what a repair target is.
 *
 * Leaf module: it imports no bot code (game constants are read as globals), so it can never be
 * part of a runtime import cycle.
 *
 * Bands (lower is more urgent): 0 critical, 1 normal, 2 fortify (ramparts and walls).
 */

/** Start repairing a structure once its hits drop below this fraction of its goal. */
export const REPAIR_START_RATIO = 0.75;

/** A non-fortification structure below this fraction of hitsMax is critical (band 0). */
export const CRITICAL_RATIO = 0.25;

/**
 * Goal hits for ramparts and walls: two creep lifetimes of rampart decay
 * (2 × RAMPART_DECAY_AMOUNT × CREEP_LIFE_TIME / RAMPART_DECAY_TIME), so a fortified rampart
 * survives until the next repairer arrives. Capped by the structure's own hitsMax.
 */
export const FORTIFY_TARGET_HITS =
	(2 * RAMPART_DECAY_AMOUNT * CREEP_LIFE_TIME) / RAMPART_DECAY_TIME;

/**
 * Range of repair: the creep must be within 3 tiles (Chebyshev) of the target (engine
 * src/game/creeps.js, `inRangeTo(target, 3)` in Creep.prototype.repair). The engine exports no
 * constant for it.
 */
export const REPAIR_RANGE = 3;

/** Most repairers (live plus queued) one room keeps. */
export const MAX_REPAIRERS_PER_ROOM = 2;

/** Ticks the repairers of a room should take to clear its backlog: one creep lifetime. */
export const TARGET_REPAIR_TIME = CREEP_LIFE_TIME;

/** The repeated body segment of a dedicated repairer. */
export const REPAIRER_SEGMENT: BodyPartConstant[] = [WORK, CARRY, MOVE];

/** Energy one WORK part spends per tick repairing (REPAIR_POWER hits at REPAIR_COST each). */
export const REPAIR_ENERGY_PER_WORK = REPAIR_POWER * REPAIR_COST;

/** 0 critical, 1 normal, 2 fortify. */
export type RepairBand = 0 | 1 | 2;

/** A repair candidate as plain data (no game object), valid for the tick it was computed in. */
export interface RepairCandidate {
	id: Id<Structure>;
	band: RepairBand;
	/** Hits the structure is repaired up to. */
	goal: number;
	hits: number;
	x: number;
	y: number;
}

/** Whether the room is visible and its controller is mine. */
export function isOwnedRoom(roomName: string): boolean {
	return Game.rooms[roomName]?.controller?.my === true;
}

/**
 * Whether `structure` is a repairable kind: a buildable type (in CONSTRUCTION_COST), with numeric
 * hits and a positive hitsMax (novice/respawn walls and controllers have none at runtime, whatever
 * the typings say), and not someone else's. Creep.repair returns OK for any Structure in range,
 * but the intent processor silently drops a target that isn't buildable, has no hitsMax or is at
 * full hits, so OK alone wouldn't tell us. Doesn't check the room; callers do.
 */
export function isRepairable(structure: Structure): boolean {
	return (
		structure.structureType in CONSTRUCTION_COST &&
		typeof structure.hitsMax === "number" &&
		structure.hitsMax > 0 &&
		typeof structure.hits === "number" &&
		(structure as OwnedStructure).my !== false
	);
}

function isFortification(structure: Structure): boolean {
	return (
		structure.structureType === STRUCTURE_RAMPART ||
		structure.structureType === STRUCTURE_WALL
	);
}

/**
 * Hits a repair restores `structure` to: min(hitsMax, FORTIFY_TARGET_HITS) for ramparts and
 * walls, else hitsMax.
 */
export function repairGoal(structure: Structure): number {
	return isFortification(structure)
		? Math.min(structure.hitsMax, FORTIFY_TARGET_HITS)
		: structure.hitsMax;
}

/**
 * The urgency band of a repairable `structure`, or undefined when it doesn't need repair yet
 * (at or above REPAIR_START_RATIO of its goal). A rampart within two decay steps of breaking is
 * critical; walls never are.
 */
export function repairBand(structure: Structure): RepairBand | undefined {
	const goal = repairGoal(structure);
	const { hits } = structure;
	if (!(hits < goal)) {
		return undefined;
	}
	if (isFortification(structure)) {
		if (
			structure.structureType === STRUCTURE_RAMPART &&
			hits <= 2 * RAMPART_DECAY_AMOUNT
		) {
			return 0;
		}
		return hits < goal * REPAIR_START_RATIO ? 2 : undefined;
	}
	if (hits < structure.hitsMax * CRITICAL_RATIO) {
		return 0;
	}
	return hits < goal * REPAIR_START_RATIO ? 1 : undefined;
}

/** Per-tick memo: room name → candidates computed at `time`. Bounded by the owned rooms seen. */
const candidateCache = new Map<
	string,
	{ time: number; candidates: readonly RepairCandidate[] }
>();

/**
 * The room's repair candidates this tick, from one FIND_STRUCTURES pass memoized per room per
 * Game.time (shared by the allocator and every repairer). Reads the registered
 * Game.rooms[room.name], never fields of a wrapper. Empty when the room isn't visible or isn't
 * mine (no find call then). Treat the result as read-only: it is shared.
 */
export function getRepairCandidates(
	room: Pick<Room, "name">,
): readonly RepairCandidate[] {
	if (!isOwnedRoom(room.name)) {
		return [];
	}
	const hit = candidateCache.get(room.name);
	if (hit !== undefined && hit.time === Game.time) {
		return hit.candidates;
	}
	const candidates: RepairCandidate[] = [];
	for (const structure of Game.rooms[room.name].find(FIND_STRUCTURES)) {
		if (!isRepairable(structure)) {
			continue;
		}
		const band = repairBand(structure);
		if (band === undefined) {
			continue;
		}
		candidates.push({
			// Id<StructureRoad> etc. aren't assignable to Id<Structure> (the brand is invariant).
			id: structure.id as Id<Structure>,
			band,
			goal: repairGoal(structure),
			hits: structure.hits,
			x: structure.pos.x,
			y: structure.pos.y,
		});
	}
	candidateCache.set(room.name, { time: Game.time, candidates });
	return candidates;
}

/**
 * Repair work left in the room, in energy: Σ (goal − hits) × REPAIR_COST over the candidates,
 * plus the structures in `targetedIds` (held by repairers) that are no longer candidates but are
 * still below their goal, so a repairer isn't released halfway (hysteresis). Targeted ids count
 * once, and only for repairable structures in this room. 0 in a room that isn't mine.
 *
 * A lower bound: the engine's ceil adds < 1 energy per finished target.
 */
export function repairWorkRemaining(
	room: Pick<Room, "name">,
	targetedIds: Iterable<Id<Structure>>,
): number {
	if (!isOwnedRoom(room.name)) {
		return 0;
	}
	const candidates = getRepairCandidates(room);
	const counted = new Set<string>();
	let work = 0;
	for (const candidate of candidates) {
		counted.add(candidate.id);
		work += (candidate.goal - candidate.hits) * REPAIR_COST;
	}
	for (const id of targetedIds) {
		if (counted.has(id)) {
			continue;
		}
		counted.add(id);
		const structure = Game.getObjectById(id);
		if (
			structure === null ||
			structure.pos.roomName !== room.name ||
			!isRepairable(structure)
		) {
			continue;
		}
		const goal = repairGoal(structure);
		if (structure.hits < goal) {
			work += (goal - structure.hits) * REPAIR_COST;
		}
	}
	return work;
}

/**
 * The best candidate not in `exclude`: lowest band, then nearest to `pos` (Chebyshev range, the
 * metric repair's range uses), then the lexicographically smallest id. Undefined when none is
 * left.
 */
export function pickRepairTarget(
	candidates: readonly RepairCandidate[],
	pos: { readonly x: number; readonly y: number },
	exclude: ReadonlySet<string>,
): RepairCandidate | undefined {
	let best: RepairCandidate | undefined;
	let bestRange = Number.POSITIVE_INFINITY;
	for (const candidate of candidates) {
		if (exclude.has(candidate.id)) {
			continue;
		}
		const range = Math.max(
			Math.abs(candidate.x - pos.x),
			Math.abs(candidate.y - pos.y),
		);
		if (
			best === undefined ||
			candidate.band < best.band ||
			(candidate.band === best.band &&
				(range < bestRange || (range === bestRange && candidate.id < best.id)))
		) {
			best = candidate;
			bestRange = range;
		}
	}
	return best;
}
