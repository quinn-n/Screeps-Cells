import _ from "lodash";
import BaseAllocator from "./allocator.base";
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

const CONSTRUCTOR_SEGMENT: BodyPartConstant[] = [WORK, CARRY, MOVE];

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

		// Parked creeps are free workers in this room with no target task
		const parkedCreeps = (
			getCreepsByRole(ROLE_WORKER_CREEP) as WorkerCreep[]
		).filter(
			(creep) =>
				creep.room.name === room.name && creep.memory.targetTask === undefined,
		);
		// Largest first, so as few creeps as possible are taken away from other tasks
		parkedCreeps.sort(
			(a, b) => this.getBuildRate(room, b) - this.getBuildRate(room, a),
		);

		for (const creep of parkedCreeps) {
			if (neededRate <= 0 || constructorCount >= MAX_CONSTRUCTORS_PER_ROOM) {
				return;
			}
			const buildRate = this.getBuildRate(room, creep);
			if (buildRate === 0) {
				continue;
			}
			console.log(
				`Assigning parked creep ${creep.name} to construction in room ${room.name}`,
			);
			creep.memory.targetTask = WORKER_TASK_BUILDING;
			creep.memory.targetConstructionSite = undefined;
			creep.memory.collectingSince = undefined;
			neededRate -= buildRate;
			constructorCount++;
		}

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
		if (workParts === 0 || capacity === 0) {
			return 0;
		}
		const buildTime = capacity / (workParts * BUILD_POWER);
		return capacity / (buildTime + this.getAverageCollectionTime(room));
	}

	/**
	 * Generates a body for a builder that can build at buildRate energy per tick on average.
	 * Capped by MAX_CREEP_SIZE and the room's energy capacity.
	 * @param buildRate (number) Energy per tick of building needed
	 */
	public generateConstructorBody(room: Room, buildRate: number) {
		const segmentRate = this.getBuildRateForParts(room, 1, CARRY_CAPACITY);
		const segmentsNeeded = Math.ceil(buildRate / segmentRate);

		const maxSegmentsForSizeLimit = Math.floor(
			MAX_CREEP_SIZE / CONSTRUCTOR_SEGMENT.length,
		);
		const segmentEnergyCost = _.sum(
			CONSTRUCTOR_SEGMENT.map((part) => BODYPART_COST[part]),
		);
		const maxSegmentsForEnergyLimit = Math.floor(
			room.energyCapacityAvailable / segmentEnergyCost,
		);

		const nSegments = Math.min(
			segmentsNeeded,
			maxSegmentsForSizeLimit,
			maxSegmentsForEnergyLimit,
		);

		const body: BodyPartConstant[] = [];
		for (let i = 0; i < nSegments; i++) {
			body.push(...CONSTRUCTOR_SEGMENT);
		}
		return body;
	}

	/**
	 * Park the smallest builders in the room until it's within MAX_CONSTRUCTORS_PER_ROOM,
	 * so rooms that already have too many shed them instead of waiting for them to die.
	 * @param queuedCount (number) Builders waiting in the spawn queue, which count toward the cap
	 * @returns (WorkerCreep[]) The builders left in the room
	 */
	private releaseConstructorsOverCap(room: Room, queuedCount: number) {
		const constructors = this.getConstructors(room);
		// Largest first, so the smallest are the ones released
		constructors.sort(
			(a, b) => this.getBuildRate(room, b) - this.getBuildRate(room, a),
		);
		const maxCreeps = Math.max(MAX_CONSTRUCTORS_PER_ROOM - queuedCount, 0);
		for (const creep of constructors.slice(maxCreeps)) {
			console.log(
				`Releasing creep ${creep.name} from construction in room ${room.name}: over the cap of ${MAX_CONSTRUCTORS_PER_ROOM} constructors`,
			);
			creep.memory.targetTask = undefined;
		}
		return constructors.slice(0, maxCreeps);
	}

	/**
	 * Park every builder in the room so other allocators can reuse them
	 */
	private releaseConstructors(room: Room) {
		for (const creep of this.getConstructors(room)) {
			console.log(
				`Releasing creep ${creep.name} from construction in room ${room.name}: nothing left to build`,
			);
			creep.memory.targetTask = undefined;
		}
	}
}
