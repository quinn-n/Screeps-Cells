import _ from "lodash";
import type { BaseCreepMemory, CreepTask, CreepType } from "./creep.types";
import { BaseRoom } from "./room";

export abstract class BaseCreep extends Creep {
	public abstract tick(): void;

	public get targetTask() {
		return this.memory.targetTask;
	}
	public set targetTask(newTask: CreepTask | undefined) {
		this.memory.targetTask = newTask;
	}

	public get currentTask() {
		return this.memory.currentTask;
	}
	protected set currentTask(newTask: CreepTask | undefined) {
		this.memory.currentTask = newTask;
	}

	public override memory: BaseCreepMemory = super.memory as BaseCreepMemory;
	public override room: BaseRoom = BaseRoom.fromRoom(this.room);
}

export function generateCreepName(baseName: string) {
	return `${baseName}-${Game.time}`;
}

export function getCreepsByRole(role: CreepType): BaseCreep[] {
	return _.filter(
		Game.creeps,
		(creep: Creep) => (creep as BaseCreep).memory.role === role,
	) as BaseCreep[];
}

export default { BaseCreep };
