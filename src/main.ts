import _ from "lodash";
import ConstructorAllocator from "./allocator.constructor";
import HarvesterAllocator from "./allocator.harvester";
import RepairerAllocator from "./allocator.repairer";
import UpgraderAllocator from "./allocator.upgrader";
import cleanup from "./cleanup";
import { createCreepInstance } from "./creep";
import { getCreepsByRole } from "./creep.base";
import { ROLE_WORKER_CREEP } from "./creep.types";
import type { WorkerCreep } from "./creep.worker";
import { BaseRoom } from "./room";

export function loop() {
	cleanup.run();

	allocateCreeps();
	tickRooms();
	tickCreeps();

	// pixelGenerator.run();
}

function tickRooms() {
	for (const room of Object.values(Game.rooms).map((room) =>
		BaseRoom.fromRoom(room),
	)) {
		if (room.controller?.my) {
			room.tick();
		}
	}
}

function tickCreeps() {
	for (const creep of Object.values(Game.creeps)) {
		// Check before instantiating: a creep queued by spawnCreep this tick is a placeholder
		// without an id, so wrapping it in a BaseCreep throws "This creep doesn't exist yet"
		if (creep.spawning) {
			continue;
		}

		createCreepInstance(creep).tick();
	}
}

function allocateCreeps() {
	/*
	Allocate workers in the following order:
	  - Harvesters
	  - Repair
	  - Constructors
	  - Upgraders
	*/
	for (const room of Object.values(Game.rooms)) {
		const controller = room.controller;

		if (controller === undefined) {
			continue;
		}

		const baseRoom = BaseRoom.fromRoom(room);
		if (controller.my) {
			const harvesterAllocator = new HarvesterAllocator();
			const harvestRatio = (2 * (controller.level ?? 0)) / 8;
			const success = harvesterAllocator.allocateCreeps(baseRoom, harvestRatio);

			// If failed to allocate any harvesters, clear all worker creep tasks and retry.
			if (!success) {
				const localWorkCreeps = _.filter(
					getCreepsByRole(ROLE_WORKER_CREEP) as WorkerCreep[],
					(creep) => {
						return creep.room.name === baseRoom.name;
					},
				);

				for (const creep of localWorkCreeps) {
					creep.memory.targetTask = undefined;
				}
				harvesterAllocator.allocateCreeps(baseRoom, harvestRatio);
			}

			// Before constructors: first pick of parked workers
			new RepairerAllocator().allocateCreeps(baseRoom);

			// Before upgraders: a queued constructor holds back new upgraders until it spawns
			const constructorAllocator = new ConstructorAllocator();
			constructorAllocator.allocateCreeps(baseRoom);

			const upgraderAllocator = new UpgraderAllocator();
			upgraderAllocator.allocateCreeps(baseRoom);
		}
	}
}
