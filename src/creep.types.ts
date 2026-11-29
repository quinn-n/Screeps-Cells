import type { RoomID } from "./types";

export type CreepType = ROLE_BASE_CREEP | ROLE_WORKER_CREEP;

export type CreepTask = "" | WorkerCreepTask;

export type ROLE_BASE_CREEP = "base_creep";
export const ROLE_BASE_CREEP: ROLE_BASE_CREEP = "base_creep";

export type ROLE_WORKER_CREEP = "worker";
export const ROLE_WORKER_CREEP: ROLE_WORKER_CREEP = "worker";

export type WORKER_TASK_HARVESTING = "harvesting";
export type WORKER_TASK_DEPOSITING = "depositing";
export type WORKER_TASK_UPGRADING = "upgrading";
export type WORKER_TASK_BUILDING = "building";
export type WORKER_TASK_REPAIRING = "repairing";

export const WORKER_TASK_HARVESTING: WORKER_TASK_HARVESTING = "harvesting";
export const WORKER_TASK_DEPOSITING: WORKER_TASK_DEPOSITING = "depositing";
export const WORKER_TASK_UPGRADING: WORKER_TASK_UPGRADING = "upgrading";
export const WORKER_TASK_BUILDING: WORKER_TASK_BUILDING = "building";
export const WORKER_TASK_REPAIRING: WORKER_TASK_REPAIRING = "repairing";

export interface BaseCreepMemory extends CreepMemory {
	role: CreepType;
	currentTask?: CreepTask;
	targetTask?: CreepTask;
	home: RoomID;
	room: RoomID;
	spawner: Id<StructureSpawn>;
	toRecycle: boolean;
}

export interface WorkerCreepMemory extends BaseCreepMemory {
	targetSource?: Id<Source>;
	currentTask: WorkerCreepTask;
	startTime: number;
	/**
	 * Source the creep is walking back to after depositing.
	 * Set while the deposit round trip is being timed; cleared on arrival.
	 */
	returningTo?: Id<Source>;
	/**
	 * Construction site a builder is working on. Picked by the creep; cleared once it's finished.
	 */
	targetConstructionSite?: Id<ConstructionSite>;
	/** Structure a repairer is restoring to its goal hits. Picked by the creep; cleared when done, gone, or released. */
	targetRepairStructure?: Id<Structure>;
	/**
	 * Tick an upgrader, builder or repairer ran out of energy and started refilling.
	 * Cleared once it's back at work, recording the trip as a room collection time.
	 */
	collectingSince?: number;
}

export type WorkerCreepTask =
	| WORKER_TASK_HARVESTING
	| WORKER_TASK_DEPOSITING
	| WORKER_TASK_UPGRADING
	| WORKER_TASK_BUILDING
	| WORKER_TASK_REPAIRING;

export interface CreepMemoryMap {
	[ROLE_BASE_CREEP]: BaseCreepMemory;
	[ROLE_WORKER_CREEP]: WorkerCreepMemory;
}
