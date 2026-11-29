import { addCollectionTime, addSourceDepositTime } from "./allocator";
import { BaseCreep } from "./creep.base";
import {
	WORKER_TASK_BUILDING,
	WORKER_TASK_DEPOSITING,
	WORKER_TASK_HARVESTING,
	WORKER_TASK_REPAIRING,
	WORKER_TASK_UPGRADING,
	type WorkerCreepMemory,
} from "./creep.types";
import { BaseRoom } from "./room";
import { isWithdrawableStore } from "./room.energy";
import {
	getRepairCandidates,
	isOwnedRoom,
	isRepairable,
	pickRepairTarget,
	REPAIR_RANGE,
	repairGoal,
} from "./room.repair";

/**
 * Range from a source at which a returning harvester counts as back.
 * Creeps waiting for a free tile mill around just outside the source.
 */
const RETURN_TRIP_RANGE = 2;

/**
 * Most repair targets a repairer tries in one tick when moveTo can't take a step toward them
 * (ERR_NO_PATH), before idling until the next tick.
 */
const MAX_REPAIR_TARGET_ATTEMPTS = 3;

export class WorkerCreep extends BaseCreep {
	public static fromCreep(creep: Creep) {
		return new WorkerCreep(creep.id);
	}

	public tick() {
		if (this.currentTask === undefined) {
			this.switchToTargetTask();
		}

		if (this.currentTask === WORKER_TASK_HARVESTING) {
			const err = this._harvest();
			if (err !== OK || this.store.getFreeCapacity() === 0) {
				if (this.targetTask === WORKER_TASK_HARVESTING) {
					this.startTime = Game.time;
					this.currentTask = WORKER_TASK_DEPOSITING;
				} else {
					this.memory.returningTo = undefined;
					this.switchToTargetTask();
				}
			}
		}

		if (this.currentTask === WORKER_TASK_DEPOSITING) {
			const err = this._deposit();
			if (err !== OK || this.store.getUsedCapacity() === 0) {
				this.currentTask = WORKER_TASK_HARVESTING;
				if (this.memory.targetSource === undefined) {
					console.log(
						`Creep ${this.name} in room ${this.room.name} has no target source!`,
					);
					return;
				}

				const timeTaken = Game.time - this.startTime;
				// If the creep didn't spend any time depositing, storage is full.
				// So don't save the deposit time.
				if (timeTaken === 0) {
					this.targetTask = undefined;
					this.switchToTargetTask();
					return;
				}

				// Keep the clock running until the creep is back at the source,
				// so the recorded time covers the whole trip away from it
				this.memory.returningTo = this.memory.targetSource;
			}
		}

		if (this.currentTask === WORKER_TASK_BUILDING) {
			// Released by the allocator; drop the job and pick up the new target task
			if (this.targetTask !== WORKER_TASK_BUILDING) {
				this.memory.targetConstructionSite = undefined;
				this.memory.collectingSince = undefined;
				this.switchToTargetTask();
			}
		}

		if (this.currentTask === WORKER_TASK_BUILDING) {
			// Clear targetSource after harvesting
			this.memory.targetSource = undefined;

			const err = this._build();
			if (err === ERR_NOT_FOUND) {
				// Nothing left to build; park until the allocator finds a new task
				this.memory.collectingSince = undefined;
				this.targetTask = undefined;
				this.switchToTargetTask();
				return;
			}
			if (err === ERR_NOT_ENOUGH_RESOURCES) {
				this._refillEnergy();
			}
		}

		if (this.currentTask === WORKER_TASK_REPAIRING) {
			// Released by the allocator; drop the job and pick up the new target task
			if (this.targetTask !== WORKER_TASK_REPAIRING) {
				this.memory.targetRepairStructure = undefined;
				this.memory.collectingSince = undefined;
				this.switchToTargetTask();
			}
		}

		if (this.currentTask === WORKER_TASK_REPAIRING) {
			// Clear targetSource after harvesting
			this.memory.targetSource = undefined;

			this._repairTask();
		}

		if (this.currentTask === WORKER_TASK_UPGRADING) {
			// Clear targetSource after harvesting
			this.memory.targetSource = undefined;

			const err = this._upgradeController();
			if (err === ERR_NOT_ENOUGH_RESOURCES) {
				this._refillEnergy();
			}
		}
	}

	/**
	 * Refill energy from the room's storage structures,
	 * or harvest it from the closest source if they're empty.
	 * Starts the collection clock, stopped by _recordCollectionTrip once the creep is back at work.
	 */
	private _refillEnergy() {
		if (this.memory.collectingSince === undefined) {
			this.memory.collectingSince = Game.time;
		}

		const collectionErr = this._collectResource(RESOURCE_ENERGY);
		// Harvest own energy if the room has none in storage
		if (collectionErr !== ERR_NOT_ENOUGH_RESOURCES) {
			return;
		}
		const source = this.findClosestSource();
		if (source === ERR_NOT_ENOUGH_RESOURCES) {
			console.log(
				`Creep ${this.name} in room ${this.room.name} has no sources to harvest from!`,
			);
			return;
		}
		this.memory.targetSource = source.id;
		this.currentTask = WORKER_TASK_HARVESTING;
	}

	/**
	 * Once the creep is back at work after refilling,
	 * record how long it spent collecting energy (including the walk back).
	 */
	private _recordCollectionTrip() {
		const collectingSince = this.memory.collectingSince;
		if (collectingSince === undefined) {
			return;
		}
		this.memory.collectingSince = undefined;
		addCollectionTime(this.room.name, Game.time - collectingSince);
	}

	/**
	 * Find the closest source to the creep.
	 * Not inteded for mass harvesting once a storage structure exists; use the allocator for that.
	 * @returns {Source | number} - The closest source to the creep, or an error code if no sources are found.
	 */
	private findClosestSource() {
		const sources = this.room.find(FIND_SOURCES_ACTIVE);
		if (sources.length === 0) {
			return ERR_NOT_ENOUGH_RESOURCES;
		}
		sources.sort((a, b) => this.pos.getRangeTo(a) - this.pos.getRangeTo(b));
		return sources[0];
	}

	private switchToTargetTask() {
		this.currentTask = this.targetTask;
	}

	/**
	 * Harvest energy from source
	 * @returns {number} - ERR_FULL if the creep is full, OK if the creep is harvesting, or the error code from Creep.harvest
	 */
	private _harvest(): number {
		const sourceId = this.memory.targetSource;

		// targetSource should be set by the allocator
		if (sourceId === undefined) {
			console.log(
				`Creep ${this.name} in room ${this.room.name} has no target source!`,
			);
			return ERR_INVALID_ARGS;
		}
		const source = Game.getObjectById(sourceId);
		if (source === null) {
			console.log(
				`Creep ${this.name} in room ${this.room.name} has an invalid target source ${this.memory.targetSource}`,
			);
			return ERR_INVALID_TARGET;
		}

		this._recordReturnTrip(source);

		if (this.store.getFreeCapacity() === 0) {
			return ERR_FULL;
		}

		const harvestError = this.harvest(source);
		if (harvestError === ERR_NOT_IN_RANGE) {
			this.moveTo(source);
			return OK;
		}

		return harvestError;
	}

	/**
	 * Once the creep is back near its source after depositing,
	 * record how long it spent away (depositing plus the walk back).
	 *
	 * The clock stops on reaching RETURN_TRIP_RANGE rather than a free tile next to the source:
	 * time spent queueing for a tile would otherwise count as time away, making each creep look
	 * like it needs the source less, letting the allocator add more creeps and crowd it further.
	 */
	private _recordReturnTrip(source: Source) {
		const returningTo = this.memory.returningTo;
		if (returningTo === undefined) {
			return;
		}
		const range = this.pos.getRangeTo(source);
		if (range > RETURN_TRIP_RANGE) {
			return;
		}
		this.memory.returningTo = undefined;
		// Reassigned to another source on the way back; the trip doesn't describe either source
		if (returningTo !== source.id) {
			return;
		}
		// Estimate the last few steps to a tile next to the source at one tile per tick
		const remainingSteps = range - 1;
		addSourceDepositTime(
			source.id,
			this,
			Game.time - this.startTime + remainingSteps,
		);
	}

	/**
	 * Collect a resource from the room.
	 * Pull from storage if the room has it, otherwise
	 * harvest from a source.
	 * @param {ResourceConstant} resource - The resource to collect
	 * @returns {number} - OK if the resource was collected, or ERR_NOT_ENOUGH_RESOURCES if the resource couldn't be found
	 */
	private _collectResource(resource: ResourceConstant) {
		const storageStructures = this.room.find(FIND_STRUCTURES, {
			filter: (s) => isWithdrawableStore(s, resource),
		});

		storageStructures.sort(
			(a, b) => this.pos.getRangeTo(a) - this.pos.getRangeTo(b),
		);

		for (const structure of storageStructures) {
			const err = this.withdraw(structure, resource);
			if (err === ERR_NOT_IN_RANGE) {
				const moveErr = this.moveTo(structure);
				// Skip this structure if the creep can't get to it
				if (moveErr === ERR_NO_PATH) {
					continue;
				}

				return OK;
			}

			if (err === OK) {
				return OK;
			}
		}

		return ERR_NOT_ENOUGH_RESOURCES;
	}

	private _deposit(resource: ResourceConstant = RESOURCE_ENERGY) {
		if (this.store[resource] === 0) {
			return ERR_NOT_ENOUGH_RESOURCES;
		}
		const target = this.room.findStorageWithSpace(resource);
		if (target === ERR_FULL) {
			return ERR_FULL;
		}

		const depositError = this.transfer(target, resource);
		if (depositError === ERR_NOT_IN_RANGE) {
			this.moveTo(target);
		}
		return OK;
	}

	private _upgradeController() {
		const controller = this.room.controller;
		if (controller === undefined) {
			return ERR_NOT_FOUND;
		}

		if (this.store[RESOURCE_ENERGY] === 0) {
			return ERR_NOT_ENOUGH_RESOURCES;
		}

		const upgradeError = this.upgradeController(controller);
		if (upgradeError === ERR_NOT_IN_RANGE) {
			this.moveTo(controller);
		} else if (upgradeError === OK) {
			this._recordCollectionTrip();
		}
		return OK;
	}

	/**
	 * Build the creep's target construction site, picking the closest one if it has none.
	 * @returns {number} - ERR_NOT_FOUND if there's nothing to build, ERR_NOT_ENOUGH_RESOURCES if the creep
	 * is out of energy, OK if building or moving to the site, or the error code from Creep.build
	 */
	private _build() {
		const site = this._getConstructionSite();
		if (site === null) {
			return ERR_NOT_FOUND;
		}

		if (this.store[RESOURCE_ENERGY] === 0) {
			return ERR_NOT_ENOUGH_RESOURCES;
		}

		const buildError = this.build(site);
		if (buildError === ERR_NOT_IN_RANGE) {
			this.moveTo(site, { range: 3 });
			return OK;
		}
		if (buildError === OK) {
			this._recordCollectionTrip();
		}
		return buildError;
	}

	/**
	 * Get the creep's target construction site.
	 * If it's finished or missing, retarget to the closest site in the room.
	 */
	private _getConstructionSite() {
		const siteId = this.memory.targetConstructionSite;
		if (siteId !== undefined) {
			const site = Game.getObjectById(siteId);
			if (site !== null) {
				return site;
			}
		}

		const site = this.pos.findClosestByRange(FIND_MY_CONSTRUCTION_SITES);
		this.memory.targetConstructionSite = site?.id;
		return site;
	}

	/**
	 * Repair the creep's target structure, refilling energy when it runs out.
	 * Parks the creep (no target task) when its room has nothing left to repair.
	 */
	private _repairTask() {
		const exclude = new Set<string>();
		let target = this._resolveRepairTarget(exclude);
		if (target === null) {
			this._parkRepairer();
			return;
		}

		if (this.store[RESOURCE_ENERGY] === 0) {
			this._refillEnergy();
			return;
		}

		let attempts = 1;
		while (this._repairOrApproach(target)) {
			// No step toward this target is possible this tick; try the next best one
			exclude.add(target.id);
			this.memory.targetRepairStructure = undefined;
			if (attempts >= MAX_REPAIR_TARGET_ATTEMPTS) {
				return;
			}
			attempts++;
			const next = this._resolveRepairTarget(exclude);
			if (next === null) {
				// Idle this tick, still repairing; the next tick picks again
				return;
			}
			target = next;
		}
	}

	/**
	 * Repair `target`, or walk toward it when it's out of range, handling repair's return codes.
	 * moveTo runs only after repair returns ERR_NOT_IN_RANGE, so the creep is never already within
	 * range of the target when it moves (moveTo with a range returns ERR_NO_PATH there).
	 * @returns true when moveTo returned ERR_NO_PATH: no step toward the target is possible this
	 * tick (an empty path, not necessarily an unreachable target)
	 */
	private _repairOrApproach(target: Structure): boolean {
		const err = this.repair(target);
		switch (err) {
			case OK:
				this._recordCollectionTrip();
				return false;
			case ERR_NOT_IN_RANGE:
				return this.moveTo(target, { range: REPAIR_RANGE }) === ERR_NO_PATH;
			case ERR_NOT_ENOUGH_RESOURCES:
				this._refillEnergy();
				return false;
			case ERR_INVALID_TARGET:
				this.memory.targetRepairStructure = undefined;
				return false;
			case ERR_NO_BODYPART:
				console.log(
					`Creep ${this.name} in room ${this.room.name} can't repair: no WORK parts; parking`,
				);
				this._parkRepairer();
				return false;
			default:
				// ERR_BUSY, ERR_NOT_OWNER, ERR_TIRED: nothing to change; try again next tick
				return false;
		}
	}

	/**
	 * The structure the creep repairs this tick: its stored target while that is still repairable
	 * and below its goal, else the best candidate in its room not in `exclude` (stored in memory).
	 * @returns null when the creep's room isn't mine or has nothing left to repair
	 */
	private _resolveRepairTarget(exclude: ReadonlySet<string>): Structure | null {
		if (!isOwnedRoom(this.room.name)) {
			return null;
		}

		const storedId = this.memory.targetRepairStructure;
		if (storedId !== undefined && !exclude.has(storedId)) {
			const stored = Game.getObjectById(storedId);
			if (
				stored !== null &&
				isRepairable(stored) &&
				stored.hits < repairGoal(stored)
			) {
				return stored;
			}
		}

		const candidate = pickRepairTarget(
			getRepairCandidates(this.room),
			this.pos,
			exclude,
		);
		this.memory.targetRepairStructure = candidate?.id;
		return candidate === undefined ? null : Game.getObjectById(candidate.id);
	}

	/** Drop the repair job and park until the allocator finds a new task. */
	private _parkRepairer() {
		this.memory.targetRepairStructure = undefined;
		this.memory.collectingSince = undefined;
		this.targetTask = undefined;
		this.switchToTargetTask();
	}

	/**
	 * Work creeps update their tasks when they're done harvesting, or when they have no task.
	 */
	protected get _shouldUpdateTask() {
		const justFinishedHarvesting =
			this.currentTask === "harvesting" && this.store.getFreeCapacity() === 0;

		const hasNoTask = this.currentTask === "";
		return justFinishedHarvesting || hasNoTask;
	}

	protected set startTime(time: number) {
		this.memory.startTime = time;
	}

	protected get startTime() {
		return this.memory.startTime;
	}

	public override memory: WorkerCreepMemory = this.memory;
	public override room: BaseRoom = BaseRoom.fromRoom(this.room);
}
