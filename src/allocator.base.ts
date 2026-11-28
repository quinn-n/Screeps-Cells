import _ from "lodash";
import { getCreepsByRole } from "./creep.base";
import { ROLE_WORKER_CREEP, type WorkerCreepTask } from "./creep.types";
import type { WorkerCreep } from "./creep.worker";
import { mean } from "./misc";
import type { BaseRoom } from "./room";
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
			const isObstacle =
				(OBSTACLE_OBJECT_TYPES as string[]).includes(structure.structureType) ||
				(structure.structureType === STRUCTURE_RAMPART &&
					!(structure as StructureRampart).my &&
					!(structure as StructureRampart).isPublic);
			if (isObstacle) {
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

	public memory: AllocatorMemory;

	public static HISTORY_LENGTH = 5;
}
