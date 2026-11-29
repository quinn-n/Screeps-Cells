import _ from "lodash";
import BaseAllocator, {
	bodyCost,
	type WorkTaskSpec,
	workerMemory,
} from "./allocator.base";
import { generateCreepName, getCreepsByRole } from "./creep.base";
import { ROLE_WORKER_CREEP, WORKER_TASK_REPAIRING } from "./creep.types";
import type { BaseRoom } from "./room";
import {
	getRepairCandidates,
	MAX_REPAIRERS_PER_ROOM,
	REPAIR_ENERGY_PER_WORK,
	REPAIRER_SEGMENT,
	repairWorkRemaining,
	TARGET_REPAIR_TIME,
} from "./room.repair";

const REPAIRER_SPEC: WorkTaskSpec = {
	task: WORKER_TASK_REPAIRING,
	maxCreeps: MAX_REPAIRERS_PER_ROOM,
	energyPerWorkPerTick: REPAIR_ENERGY_PER_WORK,
	segment: REPAIRER_SEGMENT,
	targetKey: "targetRepairStructure",
	activity: "repair",
	creepNounPlural: "repairers",
	verb: "repair",
};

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

		const parkedCreeps = this.getRoomWorkers(room).filter(
			(creep) => workerMemory(creep).targetTask === undefined,
		);
		({ neededRate, count: repairerCount } = this.pullParkedCreeps(
			REPAIRER_SPEC,
			room,
			parkedCreeps,
			(creep) => this.getRepairRate(room, creep),
			neededRate,
			repairerCount,
		));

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
		return this.getWorkRateForParts(REPAIRER_SPEC, room, workParts, capacity);
	}

	/**
	 * Generates a body for a repairer that can repair at repairRate energy per tick on average.
	 * Capped by MAX_CREEP_SIZE and the room's energy capacity.
	 * @param repairRate (number) Energy per tick of repair needed
	 */
	public generateRepairerBody(room: Room, repairRate: number) {
		return this.generateSegmentBody(
			REPAIRER_SPEC,
			room,
			repairRate,
			this.getRepairRateForParts(room, 1, CARRY_CAPACITY),
		);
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

	/** Park the smallest repairers over the cap; see BaseAllocator.releaseOverCap. */
	private releaseRepairersOverCap(room: Room, queuedCount: number) {
		return this.releaseOverCap(
			REPAIRER_SPEC,
			room,
			this.getRepairers(room),
			queuedCount,
			(creep) => this.getRepairRate(room, creep),
		);
	}

	/** Park every repairer in the room; see BaseAllocator.releaseAll. */
	private releaseRepairers(room: Room) {
		this.releaseAll(REPAIRER_SPEC, room, this.getRepairers(room));
	}
}
