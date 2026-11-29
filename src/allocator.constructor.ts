import _ from "lodash";
import BaseAllocator, { type WorkTaskSpec } from "./allocator.base";
import { generateCreepName, getCreepsByRole } from "./creep.base";
import { ROLE_WORKER_CREEP, WORKER_TASK_BUILDING } from "./creep.types";
import type { WorkerCreep } from "./creep.worker";
import type { BaseRoom } from "./room";

/**
 * Ticks to aim to finish a room's outstanding construction in.
 * One creep lifetime, so builders spawned for a job are done with it by the time they die.
 */
const TARGET_BUILD_TIME = CREEP_LIFE_TIME;

/**
 * Most builders a room may have at once, including one waiting in the spawn queue.
 * Builders that harvest for themselves crowd the sources, which throws off the harvesters'
 * deposit times and makes the harvester allocator spawn far more harvesters than it needs.
 */
const MAX_CONSTRUCTORS_PER_ROOM = 3;

const CONSTRUCTOR_SPEC: WorkTaskSpec = {
	task: WORKER_TASK_BUILDING,
	maxCreeps: MAX_CONSTRUCTORS_PER_ROOM,
	energyPerWorkPerTick: BUILD_POWER,
	segment: [WORK, CARRY, MOVE],
	targetKey: "targetConstructionSite",
	activity: "construction",
	creepNounPlural: "constructors",
	verb: "build",
};

export default class ConstructorAllocator extends BaseAllocator {
	/**
	 * Allocates enough builders to a room to finish its construction sites within TARGET_BUILD_TIME.
	 * Pulls from parked creeps first, then spawns new creeps, up to MAX_CONSTRUCTORS_PER_ROOM.
	 * Builders are only released once there's nothing left to build: releasing them as the
	 * remaining work shrinks would leave the tail end of every job to a single creep.
	 */
	public allocateCreeps(room: BaseRoom) {
		const energyNeeded = this.getConstructionEnergyNeeded(room);
		if (energyNeeded === 0) {
			this.releaseConstructors(room);
			return;
		}

		const isConstructorQueued = room.hasTaskInSpawnQueue(WORKER_TASK_BUILDING);
		const constructors = this.releaseConstructorsOverCap(
			room,
			isConstructorQueued ? 1 : 0,
		);
		let constructorCount = constructors.length + (isConstructorQueued ? 1 : 0);

		const targetRate = energyNeeded / TARGET_BUILD_TIME;
		const currentRate = _.sum(
			constructors.map((creep) => this.getBuildRate(room, creep)),
		);
		let neededRate = targetRate - currentRate;
		if (neededRate <= 0 || constructorCount >= MAX_CONSTRUCTORS_PER_ROOM) {
			return;
		}

		const parkedCreeps = (
			getCreepsByRole(ROLE_WORKER_CREEP) as WorkerCreep[]
		).filter(
			(creep) =>
				creep.room.name === room.name && creep.memory.targetTask === undefined,
		);
		({ neededRate, count: constructorCount } = this.pullParkedCreeps(
			CONSTRUCTOR_SPEC,
			room,
			parkedCreeps,
			(creep) => this.getBuildRate(room, creep),
			neededRate,
			constructorCount,
		));

		if (neededRate <= 0 || constructorCount >= MAX_CONSTRUCTORS_PER_ROOM) {
			return;
		}

		// One queued builder at a time; it's counted as a constructor as soon as it starts spawning
		if (isConstructorQueued) {
			return;
		}

		const body = this.generateConstructorBody(room, neededRate);
		// An empty body can never spawn and would block the queue forever
		if (body.length === 0) {
			return;
		}

		const name = generateCreepName(ROLE_WORKER_CREEP);
		console.log(
			`Requesting new constructor ${name} for room ${room.name} which needs ${neededRate.toFixed(2)} energy/tick of building (${energyNeeded} energy left to build)`,
		);
		room.addCreepToSpawnQueue(ROLE_WORKER_CREEP, body, name, {
			memory: {
				targetTask: WORKER_TASK_BUILDING,
			},
		});
	}

	/**
	 * Total energy still needed to finish every construction site in the room
	 */
	public getConstructionEnergyNeeded(room: Room) {
		return _.sum(
			room
				.find(FIND_MY_CONSTRUCTION_SITES)
				.map((site) => site.progressTotal - site.progress),
		);
	}

	/**
	 * Worker creeps in the room assigned to construction
	 */
	public getConstructors(room: Room) {
		return (getCreepsByRole(ROLE_WORKER_CREEP) as WorkerCreep[]).filter(
			(creep) =>
				creep.room.name === room.name &&
				creep.memory.targetTask === WORKER_TASK_BUILDING,
		);
	}

	/**
	 * Average energy per tick a creep puts into construction,
	 * including the time spent collecting energy and walking back to the site.
	 */
	public getBuildRate(room: Room, creep: WorkerCreep) {
		const workParts = creep.body.filter((part) => part.type === WORK).length;
		return this.getBuildRateForParts(
			room,
			workParts,
			creep.store.getCapacity(RESOURCE_ENERGY),
		);
	}

	/**
	 * Average energy per tick a creep with the given (unboosted) parts puts into construction
	 * @param workParts (number) Number of WORK parts
	 * @param capacity (number) Energy the creep can carry
	 */
	public getBuildRateForParts(room: Room, workParts: number, capacity: number) {
		return this.getWorkRateForParts(
			CONSTRUCTOR_SPEC,
			room,
			workParts,
			capacity,
		);
	}

	/**
	 * Generates a body for a builder that can build at buildRate energy per tick on average.
	 * Capped by MAX_CREEP_SIZE and the room's energy capacity.
	 * @param buildRate (number) Energy per tick of building needed
	 */
	public generateConstructorBody(room: Room, buildRate: number) {
		return this.generateSegmentBody(
			CONSTRUCTOR_SPEC,
			room,
			buildRate,
			this.getBuildRateForParts(room, 1, CARRY_CAPACITY),
		);
	}

	/** Park the smallest builders over the cap; see BaseAllocator.releaseOverCap. */
	private releaseConstructorsOverCap(room: Room, queuedCount: number) {
		return this.releaseOverCap(
			CONSTRUCTOR_SPEC,
			room,
			this.getConstructors(room),
			queuedCount,
			(creep) => this.getBuildRate(room, creep),
		);
	}

	/** Park every builder in the room; see BaseAllocator.releaseAll. */
	private releaseConstructors(room: Room) {
		this.releaseAll(CONSTRUCTOR_SPEC, room, this.getConstructors(room));
	}
}
