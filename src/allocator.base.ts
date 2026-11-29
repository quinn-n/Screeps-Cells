import _ from "lodash";
import { getCreepsByRole } from "./creep.base";
import {
	ROLE_WORKER_CREEP,
	type WorkerCreepMemory,
	type WorkerCreepTask,
} from "./creep.types";
import type { WorkerCreep } from "./creep.worker";
import { mean } from "./misc";
import type { BaseRoom } from "./room";
import { isObstacleStructure } from "./room.slots";
import type { RoomID } from "./types";

interface DepositRecord {
	time: number;
	/**
	 * MOVE parts per WORK part of the creep that made the trip.
	 * Same units as the move ratio used when generating harvester bodies.
	 */
	moveRatio: number;
}

/**
 * Old deposit records stored the inverse ratio (WORK parts per MOVE part) as workMoveRatio
 */
interface LegacyDepositRecord {
	time: number;
	workMoveRatio?: number;
	moveRatio?: number;
}

interface AllocatorMemory {
	/**
	 * Record of times taken for a harvester to deposit its energy and return to the source
	 */
	_sourceDepositTimes: Record<Id<Source>, DepositRecord[]>;
	_collectionTimes: Record<RoomID, number[]>;
}

/**
 * What differs between the allocators that size creeps for one energy-spending worker task
 * (building, repairing): everything else about allocating them is shared in BaseAllocator.
 */
export interface WorkTaskSpec {
	task: WorkerCreepTask;
	/** Most creeps on the task in a room at once, including one in the spawn queue */
	maxCreeps: number;
	/** Energy a creep spends on the task per WORK part per tick */
	energyPerWorkPerTick: number;
	/** The repeating unit of the task's creep body */
	segment: readonly BodyPartConstant[];
	/** Memory field holding the creep's current target, cleared when it is pulled onto the task */
	targetKey: "targetConstructionSite" | "targetRepairStructure";
	/** Log wording: "construction" in "from construction" */
	activity: string;
	/** Log wording: "constructors" in "over the cap of 3 constructors" */
	creepNounPlural: string;
	/** Log wording: "build" in "nothing left to build" */
	verb: string;
}

/**
 * A worker's memory as it may really be: raw `Game.creeps` objects carry whatever an older branch
 * or the spawn queue wrote, so every worker field is treated as possibly missing.
 */
export function workerMemory(creep: Creep): Partial<WorkerCreepMemory> {
	return creep.memory as Partial<WorkerCreepMemory>;
}

/** Energy cost of a body, from BODYPART_COST. */
export function bodyCost(body: readonly BodyPartConstant[]): number {
	return _.sum(body.map((part) => BODYPART_COST[part]));
}

export default class BaseAllocator {
	public constructor() {
		if (Memory.allocator === undefined) {
			Memory.allocator = {};
		}
		if (Memory.allocator._sourceDepositTimes === undefined) {
			Memory.allocator._sourceDepositTimes = {};
		}
		if (Memory.allocator._collectionTimes === undefined) {
			Memory.allocator._collectionTimes = {};
		}
		this.memory = Memory.allocator;
		this.migrateDepositRecords();
	}

	/**
	 * Convert deposit records saved as workMoveRatio (WORK per MOVE) to moveRatio (MOVE per WORK)
	 */
	private migrateDepositRecords() {
		for (const sourceId in this.memory._sourceDepositTimes) {
			const records = this.memory._sourceDepositTimes[
				sourceId as Id<Source>
			] as LegacyDepositRecord[];
			for (const record of records) {
				if (
					record.moveRatio === undefined &&
					record.workMoveRatio !== undefined
				) {
					record.moveRatio = 1 / record.workMoveRatio;
					delete record.workMoveRatio;
				}
			}
			// Drop anything that couldn't be converted (e.g. a creep with no MOVE parts)
			this.memory._sourceDepositTimes[sourceId as Id<Source>] = records.filter(
				(record) =>
					record.moveRatio !== undefined &&
					Number.isFinite(record.moveRatio) &&
					record.moveRatio > 0,
			) as DepositRecord[];
		}
	}

	/**
	 * Get the estimated energy extraction from a source per regen cycle
	 * @param source (Source) The source to calculate the extraction rate for
	 * @returns (number) The estimated energy extraction per regen cycle
	 */
	public getEstimatedSourceExtractionPerCycle(
		source: Source,
		task?: WorkerCreepTask,
	) {
		const currentAssignedCreeps = this.getAssignedCreeps(source, task);
		const currentExtractionRate = _.sum(
			currentAssignedCreeps.map((creep) =>
				this.calculateTotalExtractionPerCycle(source, creep as WorkerCreep),
			),
		);

		return currentExtractionRate;
	}

	/**
	 * Get all the creeps assigned to a source
	 */
	public getAssignedCreeps(source: Source, targetTask?: WorkerCreepTask) {
		const workerCreeps = getCreepsByRole(ROLE_WORKER_CREEP) as WorkerCreep[];

		return _.filter(workerCreeps, (creep: WorkerCreep) => {
			const hasMatchingTargetTask =
				targetTask === undefined || creep.memory.targetTask === targetTask;

			return creep.memory.targetSource === source.id && hasMatchingTargetTask;
		});
	}

	/**
	 * Calculates the predicted energy extracted from a source by a given creep per regen cycle
	 * @param source (Source) The source to calculate the extraction rate for
	 * @param creep (WorkerCreep) The creep to calculate the extraction rate for
	 * @returns (number) The total energy extracted per regen cycle
	 */
	public calculateTotalExtractionPerCycle(source: Source, creep: WorkerCreep) {
		return this.calculateTotalExtractionRate(source, creep) * ENERGY_REGEN_TIME;
	}

	/**
	 * Calculate the total extraction rate per tick of a source by a given creep
	 * including the time taken to deposit the energy and return to the source
	 * @param source (Source) The source to calculate the extraction rate for
	 * @param creep (WorkerCreep) The creep to calculate the extraction rate for
	 * @returns (number) The total extraction rate
	 */
	public calculateTotalExtractionRate(source: Source, creep: WorkerCreep) {
		const storageCapacity = creep.store.getCapacity();
		const extractionTime = this.getExtractionTime(creep);

		return (
			storageCapacity / (extractionTime + this.getAverageDepositTime(source))
		);
	}

	/**
	 * Calculates the mean extraction time for a given source
	 * TODO: Change this to work with a move:work ratio for a more accurate per-creep time
	 */
	public getAverageDepositTime(source: Source) {
		if (
			this.memory._sourceDepositTimes[source.id] === undefined ||
			this.memory._sourceDepositTimes[source.id].length === 0
		) {
			return 1;
		}
		return mean(
			this.memory._sourceDepositTimes[source.id].map((record) => record.time),
		);
	}

	/**
	 * Calculate the time taken to fill a creep's storage capacity from a source
	 */
	public getExtractionTime(creep: WorkerCreep) {
		const workSegments = creep.body.filter((part) => part.type === WORK).length;
		const storageCapacity = creep.store.getCapacity();
		const extractionRate = workSegments * HARVEST_POWER;
		return storageCapacity / extractionRate;
	}

	/**
	 * Calculate the time a creep with the given (unboosted) body takes to fill its storage from a source
	 */
	public getExtractionTimeForBody(body: BodyPartConstant[]) {
		const workSegments = body.filter((part) => part === WORK).length;
		const storageCapacity =
			body.filter((part) => part === CARRY).length * CARRY_CAPACITY;
		return storageCapacity / (workSegments * HARVEST_POWER);
	}

	/**
	 * Count the tiles next to a source that a creep can stand on to harvest it
	 */
	public getHarvestingSlots(source: Source) {
		const terrain = source.room.getTerrain();
		const { x, y } = source.pos;
		const top = Math.max(y - 1, 0);
		const left = Math.max(x - 1, 0);
		const bottom = Math.min(y + 1, 49);
		const right = Math.min(x + 1, 49);

		// Structures that creeps can't walk through also block a slot
		const blocked = new Set<string>();
		for (const { x: sx, y: sy, structure } of source.room.lookForAtArea(
			LOOK_STRUCTURES,
			top,
			left,
			bottom,
			right,
			true,
		)) {
			if (isObstacleStructure(structure)) {
				blocked.add(`${sx},${sy}`);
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
				if (blocked.has(`${tx},${ty}`)) {
					continue;
				}
				slots++;
			}
		}
		return slots;
	}

	/**
	 * Fraction of its time a harvester spends standing at the source, from 0 to 1.
	 * The rest of the time it's away depositing, leaving its slot free for another creep.
	 * @param extractionTime (number) Ticks the creep takes to fill up at the source
	 */
	public getSlotOccupancy(source: Source, extractionTime: number) {
		return (
			extractionTime / (extractionTime + this.getAverageDepositTime(source))
		);
	}

	/**
	 * Sum of the slot occupancy of every harvester assigned to a source.
	 * Must not exceed getHarvestingSlots(), otherwise creeps queue up waiting for a free tile.
	 */
	public getUsedHarvestingSlots(source: Source, task?: WorkerCreepTask) {
		return _.sum(
			this.getAssignedCreeps(source, task).map((creep) =>
				this.getSlotOccupancy(source, this.getExtractionTime(creep)),
			),
		);
	}

	/**
	 * Calculates the mean collection time for a given room
	 * @param room (Room) The room to calculate the collection time for
	 */
	public getAverageCollectionTime(room: Room) {
		if (
			this.memory._collectionTimes[room.name] === undefined ||
			this.memory._collectionTimes[room.name].length === 0
		) {
			return 1;
		}
		return mean(this.memory._collectionTimes[room.name]);
	}

	/**
	 * Add a new collection time to the room's history.
	 * If the history is longer than HISTORY_LENGTH, remove the oldest entries.
	 * @param room (BaseRoom) The room to add a collection time for
	 * @param time (number) The time taken to collect the energy
	 */
	public addCollectionTime(room: BaseRoom, time: number) {
		if (this.memory._collectionTimes[room.name] === undefined) {
			this.memory._collectionTimes[room.name] = [];
		}

		this.memory._collectionTimes[room.name].unshift(time);
		while (
			this.memory._collectionTimes[room.name].length >
			BaseAllocator.HISTORY_LENGTH
		) {
			this.memory._collectionTimes[room.name].pop();
		}
	}

	/**
	 * Average energy per tick a creep with the given (unboosted) parts puts into a work task,
	 * including the time spent collecting energy and walking back to the target.
	 * @param workParts (number) Number of WORK parts
	 * @param capacity (number) Energy the creep can carry
	 */
	protected getWorkRateForParts(
		spec: WorkTaskSpec,
		room: Room,
		workParts: number,
		capacity: number,
	) {
		if (workParts === 0 || capacity === 0) {
			return 0;
		}
		const workTime = capacity / (workParts * spec.energyPerWorkPerTick);
		return capacity / (workTime + this.getAverageCollectionTime(room));
	}

	/**
	 * Generates a body of repeated spec.segment that can work at `rate` energy per tick on average.
	 * Capped by MAX_CREEP_SIZE and the room's energy capacity.
	 * @param rate (number) Energy per tick of work needed
	 * @param segmentRate (number) The rate one segment provides
	 */
	protected generateSegmentBody(
		spec: WorkTaskSpec,
		room: Room,
		rate: number,
		segmentRate: number,
	) {
		const segmentsNeeded = Math.ceil(rate / segmentRate);

		const maxSegmentsForSizeLimit = Math.floor(
			MAX_CREEP_SIZE / spec.segment.length,
		);
		const maxSegmentsForEnergyLimit = Math.floor(
			room.energyCapacityAvailable / bodyCost(spec.segment),
		);

		const nSegments = Math.min(
			segmentsNeeded,
			maxSegmentsForSizeLimit,
			maxSegmentsForEnergyLimit,
		);

		const body: BodyPartConstant[] = [];
		for (let i = 0; i < nSegments; i++) {
			body.push(...spec.segment);
		}
		return body;
	}

	/**
	 * Park the smallest of `creeps` (all on the task, in the room) until it's within spec.maxCreeps,
	 * so rooms that already have too many shed them instead of waiting for them to die.
	 * Sorts `creeps` in place, largest first.
	 * @param queuedCount (number) Creeps waiting in the spawn queue, which count toward the cap
	 * @returns The creeps left on the task
	 */
	protected releaseOverCap<T extends Creep>(
		spec: WorkTaskSpec,
		room: Room,
		creeps: T[],
		queuedCount: number,
		rateOf: (creep: T) => number,
	) {
		// Largest first, so the smallest are the ones released
		creeps.sort((a, b) => rateOf(b) - rateOf(a));
		const maxCreeps = Math.max(spec.maxCreeps - queuedCount, 0);
		for (const creep of creeps.slice(maxCreeps)) {
			console.log(
				`Releasing creep ${creep.name} from ${spec.activity} in room ${room.name}: over the cap of ${spec.maxCreeps} ${spec.creepNounPlural}`,
			);
			workerMemory(creep).targetTask = undefined;
		}
		return creeps.slice(0, maxCreeps);
	}

	/**
	 * Park every one of `creeps` (all on the task, in the room) so other allocators can reuse them
	 */
	protected releaseAll(spec: WorkTaskSpec, room: Room, creeps: Creep[]) {
		for (const creep of creeps) {
			console.log(
				`Releasing creep ${creep.name} from ${spec.activity} in room ${room.name}: nothing left to ${spec.verb}`,
			);
			workerMemory(creep).targetTask = undefined;
		}
	}

	/**
	 * Put parked creeps (free workers in the room with no target task) onto the task, largest
	 * first so as few creeps as possible are taken away from other tasks, until the needed rate is
	 * met or spec.maxCreeps is reached. Skips creeps that can't do the work (rate 0).
	 * Sorts `parkedCreeps` in place.
	 * @param neededRate (number) Energy per tick of work still needed
	 * @param count (number) Creeps already on the task (live plus queued)
	 * @returns The needed rate and creep count after pulling
	 */
	protected pullParkedCreeps<T extends Creep>(
		spec: WorkTaskSpec,
		room: Room,
		parkedCreeps: T[],
		rateOf: (creep: T) => number,
		neededRate: number,
		count: number,
	) {
		parkedCreeps.sort((a, b) => rateOf(b) - rateOf(a));

		for (const creep of parkedCreeps) {
			if (neededRate <= 0 || count >= spec.maxCreeps) {
				break;
			}
			const rate = rateOf(creep);
			if (rate === 0) {
				continue;
			}
			console.log(
				`Assigning parked creep ${creep.name} to ${spec.activity} in room ${room.name}`,
			);
			const memory = workerMemory(creep);
			memory.targetTask = spec.task;
			memory[spec.targetKey] = undefined;
			memory.collectingSince = undefined;
			neededRate -= rate;
			count++;
		}
		return { neededRate, count };
	}

	public memory: AllocatorMemory;

	public static HISTORY_LENGTH = 5;
}
