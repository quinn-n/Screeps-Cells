import _ from "lodash";
import BaseAllocator from "./allocator.base";
import { generateCreepName, getCreepsByRole } from "./creep.base";
import {
	ROLE_WORKER_CREEP,
	WORKER_TASK_REPAIRING,
	type WorkerCreepMemory,
} from "./creep.types";
import type { BaseRoom } from "./room";
import {
	getRepairCandidates,
	MAX_REPAIRERS_PER_ROOM,
	REPAIR_ENERGY_PER_WORK,
	REPAIRER_SEGMENT,
	repairWorkRemaining,
	TARGET_REPAIR_TIME,
} from "./room.repair";

/**
 * A worker's memory as it may really be: raw `Game.creeps` objects carry whatever an older branch
 * or the spawn queue wrote, so every worker field is treated as possibly missing.
 */
function workerMemory(creep: Creep): Partial<WorkerCreepMemory> {
	return creep.memory as Partial<WorkerCreepMemory>;
}

/** Energy cost of a body, from BODYPART_COST. */
function bodyCost(body: readonly BodyPartConstant[]): number {
	return _.sum(body.map((part) => BODYPART_COST[part]));
}

export default class RepairerAllocator extends BaseAllocator {
	/**
	 * Allocates enough repairers to a room to clear its repair backlog within TARGET_REPAIR_TIME.
	 * Pulls from parked creeps first, then spawns a new creep, up to MAX_REPAIRERS_PER_ROOM
	 * (live plus queued). A dedicated repairer is only spawned when the backlog is worth at least
	 * its body cost, or something is critical, so trickle damage (road wear) doesn't keep a creep
	 * alive for it. Repairers are released only once nothing is left to repair; structures they
	 * still hold count as work until they reach their goal.
	 *
	 * Pulling and spawning are sized from candidate work only: a new creep can only pick a
	 * candidate, so sizing it for a held structure (above REPAIR_START_RATIO, below its goal) would
	 * have it park at once and be pulled again next tick, or be spawned only to park at birth. For
	 * the same reason a repairer busy on such a held structure isn't counted against the candidates'
	 * need: it finishes its held target first, and counting it could leave a critical candidate
	 * waiting. That may over-provide until the held target is done (bounded by the cap), but every
	 * creep it adds has a candidate to work on. With no candidates the need is 0: nothing is pulled
	 * or queued.
	 */
	public allocateCreeps(room: BaseRoom) {
		const candidateWork = repairWorkRemaining(room, []);
		const busyOnHeld = new Set<string>();
		for (const creep of this.getRepairers(room)) {
			if (this.isBusyOnHeldTarget(room, creep, candidateWork)) {
				busyOnHeld.add(creep.name);
			}
		}
		if (candidateWork === 0 && busyOnHeld.size === 0) {
			this.releaseRepairers(room);
			return;
		}

		const isRepairerQueued = room.hasTaskInSpawnQueue(WORKER_TASK_REPAIRING);
		const repairers = this.releaseRepairersOverCap(
			room,
			isRepairerQueued ? 1 : 0,
		);
		let repairerCount = repairers.length + (isRepairerQueued ? 1 : 0);

		const targetRate = candidateWork / TARGET_REPAIR_TIME;
		const currentRate = _.sum(
			repairers
				.filter((creep) => !busyOnHeld.has(creep.name))
				.map((creep) => this.getRepairRate(room, creep)),
		);
		let neededRate = targetRate - currentRate;
		if (neededRate <= 0 || repairerCount >= MAX_REPAIRERS_PER_ROOM) {
			return;
		}

		// Parked creeps are free workers in this room with no target task
		const parkedCreeps = this.getRoomWorkers(room).filter(
			(creep) => workerMemory(creep).targetTask === undefined,
		);
		// Largest first, so as few creeps as possible are taken away from other tasks
		parkedCreeps.sort(
			(a, b) => this.getRepairRate(room, b) - this.getRepairRate(room, a),
		);

		for (const creep of parkedCreeps) {
			if (neededRate <= 0 || repairerCount >= MAX_REPAIRERS_PER_ROOM) {
				return;
			}
			const repairRate = this.getRepairRate(room, creep);
			if (repairRate === 0) {
				continue;
			}
			console.log(
				`Assigning parked creep ${creep.name} to repair in room ${room.name}`,
			);
			const memory = workerMemory(creep);
			memory.targetTask = WORKER_TASK_REPAIRING;
			memory.targetRepairStructure = undefined;
			memory.collectingSince = undefined;
			neededRate -= repairRate;
			repairerCount++;
		}

		if (neededRate <= 0 || repairerCount >= MAX_REPAIRERS_PER_ROOM) {
			return;
		}

		// One queued repairer at a time; it's counted as a repairer as soon as it starts spawning
		if (isRepairerQueued) {
			return;
		}

		const body = this.generateRepairerBody(room, neededRate);
		// An empty body can never spawn and would block the queue forever
		if (body.length === 0) {
			return;
		}
		// Trickle damage alone isn't worth a creep: spawn only for a backlog worth the body, or
		// for something critical
		if (
			bodyCost(body) > candidateWork &&
			!getRepairCandidates(room).some((candidate) => candidate.band === 0)
		) {
			return;
		}

		const name = generateCreepName(ROLE_WORKER_CREEP);
		console.log(
			`Requesting new repairer ${name} for room ${room.name} which needs ${neededRate.toFixed(2)} energy/tick of repair (${candidateWork.toFixed(0)} energy left to repair)`,
		);
		room.addCreepToSpawnQueue(ROLE_WORKER_CREEP, body, name, {
			memory: {
				targetTask: WORKER_TASK_REPAIRING,
			},
		});
	}

	/**
	 * Live worker creeps in the room assigned to repair. Reads creep.memory directly: the objects
	 * are raw Game.creeps entries, not WorkerCreep instances.
	 */
	public getRepairers(room: Pick<Room, "name">): Creep[] {
		return this.getRoomWorkers(room).filter(
			(creep) => workerMemory(creep).targetTask === WORKER_TASK_REPAIRING,
		);
	}

	/**
	 * Average energy per tick a creep puts into repair,
	 * including the time spent collecting energy and walking back to the target.
	 * Counts active WORK parts only: repair returns ERR_NO_BODYPART for a creep whose WORK parts
	 * are all damaged, so such a creep has rate 0 and is never pulled just to park again.
	 */
	public getRepairRate(room: Room, creep: Creep) {
		const workParts = creep.getActiveBodyparts(WORK);
		return this.getRepairRateForParts(
			room,
			workParts,
			creep.store.getCapacity(RESOURCE_ENERGY),
		);
	}

	/**
	 * Average energy per tick a creep with the given (unboosted) parts puts into repair
	 * @param workParts (number) Number of WORK parts
	 * @param capacity (number) Energy the creep can carry
	 */
	public getRepairRateForParts(
		room: Room,
		workParts: number,
		capacity: number,
	) {
		if (workParts === 0 || capacity === 0) {
			return 0;
		}
		const repairTime = capacity / (workParts * REPAIR_ENERGY_PER_WORK);
		return capacity / (repairTime + this.getAverageCollectionTime(room));
	}

	/**
	 * Generates a body for a repairer that can repair at repairRate energy per tick on average.
	 * Capped by MAX_CREEP_SIZE and the room's energy capacity.
	 * @param repairRate (number) Energy per tick of repair needed
	 */
	public generateRepairerBody(room: Room, repairRate: number) {
		const segmentRate = this.getRepairRateForParts(room, 1, CARRY_CAPACITY);
		const segmentsNeeded = Math.ceil(repairRate / segmentRate);

		const maxSegmentsForSizeLimit = Math.floor(
			MAX_CREEP_SIZE / REPAIRER_SEGMENT.length,
		);
		const maxSegmentsForEnergyLimit = Math.floor(
			room.energyCapacityAvailable / bodyCost(REPAIRER_SEGMENT),
		);

		const nSegments = Math.min(
			segmentsNeeded,
			maxSegmentsForSizeLimit,
			maxSegmentsForEnergyLimit,
		);

		const body: BodyPartConstant[] = [];
		for (let i = 0; i < nSegments; i++) {
			body.push(...REPAIRER_SEGMENT);
		}
		return body;
	}

	/**
	 * Whether `creep` holds a structure that is no longer a candidate but is still below its goal
	 * (the hysteresis in repairWorkRemaining): adding its target to the candidates' work then adds
	 * work. Targets that are candidates add nothing and cost no lookup. The comparison is exact:
	 * both sides sum the same candidates in the same order, and a held deficit adds at least
	 * REPAIR_COST.
	 * @param candidateWork (number) repairWorkRemaining(room, []) this tick
	 */
	private isBusyOnHeldTarget(
		room: Pick<Room, "name">,
		creep: Creep,
		candidateWork: number,
	): boolean {
		const id = workerMemory(creep).targetRepairStructure;
		return id !== undefined && repairWorkRemaining(room, [id]) > candidateWork;
	}

	/**
	 * Worker creeps standing in the room, skipping id-less spawn stubs (whose accessors throw).
	 */
	private getRoomWorkers(room: Pick<Room, "name">): Creep[] {
		return getCreepsByRole(ROLE_WORKER_CREEP).filter(
			(creep: Creep) => Boolean(creep.id) && creep.room.name === room.name,
		);
	}

	/**
	 * Park the smallest repairers in the room until it's within MAX_REPAIRERS_PER_ROOM,
	 * so rooms that already have too many shed them instead of waiting for them to die.
	 * @param queuedCount (number) Repairers waiting in the spawn queue, which count toward the cap
	 * @returns (Creep[]) The repairers left in the room
	 */
	private releaseRepairersOverCap(room: Room, queuedCount: number) {
		const repairers = this.getRepairers(room);
		// Largest first, so the smallest are the ones released
		repairers.sort(
			(a, b) => this.getRepairRate(room, b) - this.getRepairRate(room, a),
		);
		const maxCreeps = Math.max(MAX_REPAIRERS_PER_ROOM - queuedCount, 0);
		for (const creep of repairers.slice(maxCreeps)) {
			console.log(
				`Releasing creep ${creep.name} from repair in room ${room.name}: over the cap of ${MAX_REPAIRERS_PER_ROOM} repairers`,
			);
			workerMemory(creep).targetTask = undefined;
		}
		return repairers.slice(0, maxCreeps);
	}

	/**
	 * Park every repairer in the room so other allocators can reuse them
	 */
	private releaseRepairers(room: Room) {
		for (const creep of this.getRepairers(room)) {
			console.log(
				`Releasing creep ${creep.name} from repair in room ${room.name}: nothing left to repair`,
			);
			workerMemory(creep).targetTask = undefined;
		}
	}
}
