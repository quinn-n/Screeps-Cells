import _ from "lodash";
import BaseAllocator from "./allocator.base";
import { generateCreepName } from "./creep.base";
import {
	ROLE_WORKER_CREEP,
	WORKER_TASK_BUILDING,
	WORKER_TASK_HARVESTING,
	WORKER_TASK_REPAIRING,
	WORKER_TASK_UPGRADING,
	type WorkerCreepMemory,
	type WorkerCreepTask,
} from "./creep.types";
import { mean } from "./misc";
import type { BaseRoom } from "./room";
import { hasWithdrawableEnergy } from "./room.energy";
import { REPAIR_ENERGY_PER_WORK } from "./room.repair";
import {
	constructorSlotOccupancy,
	countControllerSlots,
	getCachedCount,
	getCachedTerrain,
	upgraderCap,
	workerSlotOccupancy,
} from "./room.slots";

export default class UpgraderAllocator extends BaseAllocator {
	/**
	 * Allocate upgraders to a room based on the room's energy production, up to getUpgraderCap().
	 * Above the cap it only stops spawning: existing upgraders are never released or retasked.
	 *
	 * Known approximation (accepted): an upgrader queued below the cap is not purged from the
	 * spawn queue if the cap drops before it spawns, so it can still take the room one over.
	 * @param room
	 */
	public allocateCreeps(room: BaseRoom) {
		// If there's already an upgrader in the spawn queue, don't add another
		if (room.hasRoleInSpawnQueue(ROLE_WORKER_CREEP)) {
			return;
		}

		// BaseRoom is a `new Room(name)` whose energyAvailable is always 0: read the cap's
		// energy state from the registered room only.
		const live = Game.rooms[room.name];
		if (!live?.controller?.my) {
			return;
		}
		// The cap is at least 1, so with no upgraders it never needs computing
		const count = this.countUpgraders(live.name);
		if (count >= 1 && count >= this.getUpgraderCap(live)) {
			return;
		}

		const sources = room.find(FIND_SOURCES);
		const energyProductionPerCycle = _.sum(
			sources.map((source) =>
				this.getEstimatedSourceExtractionPerCycle(source),
			),
		);

		const energyConsumptionPerCycle = room.getEnergySpent();

		const energySurplusPerCycle =
			energyProductionPerCycle - energyConsumptionPerCycle;

		/*
		 * If the room is stockpiling energy, try to save 10% of the energy produced per cycle.
		 */
		const targetSurplusPerCycle = room.isStockpilingEnergy()
			? energyProductionPerCycle * 0.1
			: 0;

		const energyExpenditureNeeded =
			energySurplusPerCycle - targetSurplusPerCycle;

		const upgraderBody = this.generateUpgraderBody(
			room,
			energyExpenditureNeeded,
		);

		// An empty body can never spawn and would block the queue forever
		if (upgraderBody.length === 0) {
			return;
		}

		const name = generateCreepName(ROLE_WORKER_CREEP);
		room.addCreepToSpawnQueue(ROLE_WORKER_CREEP, upgraderBody, name, {
			memory: {
				targetTask: WORKER_TASK_UPGRADING,
			},
		});
	}

	/**
	 * Generates a body for an upgrader that can upgrade the controller at a given capacity
	 * @param room
	 * @param capacity
	 */
	public generateUpgraderBody(room: BaseRoom, capacity: number) {
		const UPGRADER_SEGMENT = [WORK, MOVE, CARRY];

		// Find the number of segments needed to meet demand
		const upgradeTime = CARRY_CAPACITY / UPGRADE_CONTROLLER_POWER;
		const collectionTime = this.getAverageCollectionTime(room);
		// Number of harvests per segment cycle can be done per regen
		const harvestsPerCycle = Math.floor(
			ENERGY_REGEN_TIME / (upgradeTime + collectionTime),
		);
		const energyNeededPerHarvest = capacity / harvestsPerCycle;
		const segmentsNeeded = Math.ceil(energyNeededPerHarvest / CARRY_CAPACITY);

		// Find the maximum number of segments possible
		const maxSegmentsForSizeLimit = Math.floor(
			MAX_CREEP_SIZE / UPGRADER_SEGMENT.length,
		);
		const segmentEnergyCost = _.sum(
			UPGRADER_SEGMENT.map((part) => BODYPART_COST[part]),
		);
		const maxSegmentsForEnergyLimit = Math.floor(
			room.energyCapacityAvailable / segmentEnergyCost,
		);
		const maxSegments = Math.min(
			maxSegmentsForSizeLimit,
			maxSegmentsForEnergyLimit,
		);

		const nSegments = Math.min(segmentsNeeded, maxSegments);

		const body: BodyPartConstant[] = [];
		for (let i = 0; i < nSegments; i++) {
			body.push(...UPGRADER_SEGMENT);
		}
		return body;
	}

	/**
	 * Upgraders in a room, including ones still spawning (they'll be upgrading soon).
	 */
	public countUpgraders(roomName: string) {
		return this.roomWorkers(roomName, WORKER_TASK_UPGRADING).length;
	}

	/**
	 * Most upgraders the room should have, at least 1:
	 * - 1 while the spawn is refilling (energy below capacity) or the controller is at max level,
	 *   so upgraders don't compete with refilling for source tiles and energy;
	 * - otherwise the free source slots (after harvesters, and refilling constructors and
	 *   repairers), capped by the tiles in upgrade range of the controller.
	 * Slot counts are heap-cached per source/controller id, keyed by the room's structure count.
	 * @param live (Room) The registered Game.rooms room, never a BaseRoom
	 */
	public getUpgraderCap(live: Room) {
		const controller = live.controller;
		if (
			controller === undefined ||
			CONTROLLER_LEVELS[controller.level] === undefined ||
			live.energyAvailable < live.energyCapacityAvailable
		) {
			return 1;
		}

		const structures = live.find(FIND_STRUCTURES);
		const version = structures.length;

		let sourceSlots = 0;
		let harvesterSlots = 0;
		for (const source of live.find(FIND_SOURCES)) {
			sourceSlots += getCachedCount(source.id, version, () =>
				this.getHarvestingSlots(source),
			);
			harvesterSlots += this.getUsedHarvestingSlots(
				source,
				WORKER_TASK_HARVESTING,
			);
		}

		// Constructors and repairers refill by harvesting, so they take source slots part of
		// the time
		const withdrawable = hasWithdrawableEnergy(structures);
		// NaN for no history, which workerSlotOccupancy treats as "no history"
		const collectionTime = mean(this.memory._collectionTimes[live.name] ?? []);
		let workerSlots = 0;
		for (const creep of this.roomWorkers(live.name, WORKER_TASK_BUILDING)) {
			workerSlots += constructorSlotOccupancy(
				countWorkParts(creep),
				// null for a creep with no CARRY parts
				creep.store.getCapacity(RESOURCE_ENERGY) ?? 0,
				collectionTime,
				withdrawable,
			);
		}
		for (const creep of this.roomWorkers(live.name, WORKER_TASK_REPAIRING)) {
			workerSlots += workerSlotOccupancy(
				countWorkParts(creep),
				// null for a creep with no CARRY parts
				creep.store.getCapacity(RESOURCE_ENERGY) ?? 0,
				collectionTime,
				withdrawable,
				REPAIR_ENERGY_PER_WORK,
			);
		}

		const controllerSlots = getCachedCount(controller.id, version, () =>
			countControllerSlots(live, controller, getCachedTerrain(live)),
		);

		return upgraderCap(
			sourceSlots,
			harvesterSlots,
			workerSlots,
			controllerSlots,
		);
	}

	/**
	 * Worker creeps in a room with the given target task, spawning ones included.
	 * Iterates Game.creeps rather than room.find(FIND_MY_CREEPS), which skips spawning creeps.
	 */
	private roomWorkers(roomName: string, task: WorkerCreepTask) {
		const workers: Creep[] = [];
		for (const creep of Object.values(Game.creeps)) {
			// The id-less stub spawnCreep inserts for the rest of the tick has throwing accessors
			if (!creep.id) {
				continue;
			}
			// Safe: every field read below is optional on Partial, so any stored shape is tolerated
			const memory = creep.memory as Partial<WorkerCreepMemory>;
			if (
				memory.role === ROLE_WORKER_CREEP &&
				memory.targetTask === task &&
				creep.room.name === roomName
			) {
				workers.push(creep);
			}
		}
		return workers;
	}
}

/** WORK parts in a creep's body, damaged ones included (they still occupy the creep's time). */
function countWorkParts(creep: Creep): number {
	return creep.body.filter((part) => part.type === WORK).length;
}
