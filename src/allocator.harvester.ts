import _ from "lodash";
import BaseAllocator from "./allocator.base";
import { generateCreepName, getCreepsByRole } from "./creep.base";
import { ROLE_WORKER_CREEP, WORKER_TASK_HARVESTING } from "./creep.types";
import type { WorkerCreep } from "./creep.worker";
import { roundToPowerOfTwo } from "./misc";
import { BaseRoom } from "./room";

/** Tolerance for floating point error when comparing slot usage */
const SLOT_EPSILON = 1e-6;

export default class HarvesterAllocator extends BaseAllocator {
	public tick() {
		for (const room of Object.values(Game.rooms)) {
			const controller = room.controller;
			// If there's no controller, this isn't my room.
			if (controller === undefined || !controller.my) {
				return;
			}

			// Scale up the energy harvested based on the controller level
			const harvestRatio = Math.min(controller.level / 4, 1);
			this.allocateCreeps(BaseRoom.fromRoom(room), harvestRatio);
		}
	}

	/**
	 * Allocates the right number of harvesters to each source in a room
	 * @param harvestRatio (number) How much energy to harvest from each source from 0 to 1
	 * @returns (boolean) False if failed to allocate capacity when needed, otherwise true
	 */
	public allocateCreeps(room: Room, harvestRatio: number) {
		const sources = room.find(FIND_SOURCES);
		let success = false;
		for (const source of sources) {
			// TODO: Set energyToHarvest based on the room's energy demand.
			// to allow for harvesters to be reused for other tasks when storage is full.
			const energyToHarvest = source.energyCapacity * harvestRatio;
			this.removeExcessHarvesters(source, energyToHarvest);
			// Don't use ||= here: it would skip every source after the first success
			success = this.addRequiredHarvesters(source, energyToHarvest) || success;
		}
		return success;
	}

	/**
	 * Adds harvesters to a source until the estimated energy extraction per cycle.
	 * Pulls from unused creeps first, then spawns largest creeps possible.
	 * @param source (Source) The source to add harvesters to
	 * @param minEnergy (number) The minimum energy to harvest from the source
	 * @returns (boolean) False if failed to allocate capacity when needed, otherwise true
	 */
	public addRequiredHarvesters(source: Source, minEnergy: number) {
		const room = BaseRoom.fromRoom(source.room);

		const currentEstimate = this.getEstimatedSourceExtractionPerCycle(
			source,
			WORKER_TASK_HARVESTING,
		);
		let neededCapacity = minEnergy - currentEstimate;

		const unusedCreeps = _.filter(
			getCreepsByRole(ROLE_WORKER_CREEP),
			(creep: WorkerCreep) => {
				return creep.memory.targetTask === undefined;
			},
		) as WorkerCreep[];

		// Sort unused creeps from largest to smallest
		unusedCreeps.sort((a, b) => {
			return (
				this.calculateTotalExtractionPerCycle(source, b) -
				this.calculateTotalExtractionPerCycle(source, a)
			);
		});

		// Only as many creeps as can fit around the source at once, accounting for
		// the share of their time they spend away depositing
		const totalSlots = this.getHarvestingSlots(source);
		let usedSlots = this.getUsedHarvestingSlots(source, WORKER_TASK_HARVESTING);

		// Add unused creeps from largest to smallest until we reach the needed capacity
		let capacityAdded = 0;
		for (const creep of unusedCreeps) {
			if (capacityAdded >= neededCapacity) {
				break;
			}
			const occupancy = this.getSlotOccupancy(
				source,
				this.getExtractionTime(creep),
			);
			if (usedSlots + occupancy > totalSlots + SLOT_EPSILON) {
				continue;
			}
			const extractionRate = this.calculateTotalExtractionPerCycle(
				source,
				creep,
			);
			creep.memory.targetSource = source.id;
			creep.memory.targetTask = WORKER_TASK_HARVESTING;
			capacityAdded += extractionRate;
			usedSlots += occupancy;
		}

		// If we still need more capacity, spawn new creeps
		neededCapacity -= capacityAdded;

		// If there's already a harvester in the spawn queue, don't add another.
		// Only harvesters block this; queued upgraders must not starve the room of harvesters.
		if (room.hasTaskInSpawnQueue(WORKER_TASK_HARVESTING)) {
			// Failed to allocate capacity when needed: the source has no harvesting capacity at all
			return neededCapacity <= 0 || currentEstimate + capacityAdded > 0;
		}

		if (neededCapacity <= 0) {
			return true;
		}

		const harvesterBody = this.generateHarvesterBody(
			source,
			neededCapacity / ENERGY_REGEN_TIME,
		);
		if (harvesterBody.length === 0) {
			console.log(
				`Couldn't generate a harvester body for source ${source.id}; not queueing a harvester.`,
			);
			return currentEstimate + capacityAdded > 0;
		}

		const newOccupancy = this.getSlotOccupancy(
			source,
			this.getExtractionTimeForBody(harvesterBody),
		);
		if (usedSlots + newOccupancy > totalSlots + SLOT_EPSILON) {
			// The source is as busy as it can get; more creeps would only wait for a free tile.
			// Not a failure as long as something is harvesting it.
			return currentEstimate + capacityAdded > 0;
		}

		const name = generateCreepName(ROLE_WORKER_CREEP);
		console.log(
			`Requesting new harvester ${name} for source ${source.id} which needs ${neededCapacity} capacity.`,
		);
		// Harvesters go to the front of the queue so they're never stuck behind upgraders
		room.addCreepToSpawnQueue(
			ROLE_WORKER_CREEP,
			harvesterBody,
			name,
			{
				memory: {
					targetSource: source.id,
					targetTask: WORKER_TASK_HARVESTING,
				},
			},
			true,
		);
		return true;
	}

	/**
	 * Generates a body for a harvester that can extract maxCapacity energy per tick on average from a source.
	 * If the body is too large for MAX_CREEP_SIZE, or too expensive for the room's energy capacity, it will be capped.
	 * @param source (Source) The source to generate the body for
	 * @param maxCapacity (number) The maximum energy to extract from the source per tick
	 * @returns (BodyPartConstant[]) The body for the harvester
	 */
	public generateHarvesterBody(source: Source, maxCapacity: number) {
		// Guesstimate a good ratio for now; there is likely an optimal ratio
		// for energy extracted per creep vs energy cost of said creep
		// when considering the cost of (WORK + CARRY) vs (MOVE) parts
		// but that's a problem for another day. This 1:1 ratio is "good enough" and easy to tweak by eye.
		const targetHarvestDepositTimeRatio = 1;

		// harvestTime is will always be the same assuming there's a 1:1 ratio of work to carry parts
		const harvestTime = HARVEST_POWER / CARRY_CAPACITY;

		// (n / x) + b
		const depositTimeToMoveRatioFcn = this.getMoveRatioFromTimeFunction(
			source.id,
		);

		const targetDepositTime = harvestTime / targetHarvestDepositTimeRatio;
		// Round to the nearest power of 2 (including negative powers)
		// because you can't add less than 1 move part to a creep
		let targetMoveRatio = depositTimeToMoveRatioFcn(targetDepositTime);
		// The fitted curve can produce nonsense (NaN, negative) from noisy data; fall back to 1:1
		if (!Number.isFinite(targetMoveRatio) || targetMoveRatio <= 0) {
			targetMoveRatio = 1;
		}
		const roundedMoveRatio = roundToPowerOfTwo(targetMoveRatio);
		// Cap move ratio at 2, as this will result in creeps with 1:1 work:move parts which will move at max speed
		// (except on swamp. Might be worth considering in the future.)
		const cappedMoveRatio = Math.min(roundedMoveRatio, 2);

		// TODO: Use updated deposit time calculated from inverse depositTimeToMoveRatioFcn to account for rounding.
		const calculatedDepositTime = targetDepositTime;
		const segmentExtractionPerTick =
			CARRY_CAPACITY / (harvestTime + calculatedDepositTime);

		// Get the number of work segments needed to extract maxCapacity per tick
		// maxCapacity / segmentExtractionPerTick * parts per segment ([WORK, CARRY])
		const maxWorkSegmentsNeededForExtraction =
			Math.ceil(maxCapacity / segmentExtractionPerTick) * 2;

		// Get max possible work segments for a maximum size creep
		// See notebook for math work again
		const maxWorkSegmentsForSizeLimit = Math.floor(
			MAX_CREEP_SIZE / (cappedMoveRatio + 2),
		);

		// Get max possible work segments for a maximum cost creep
		// cost of work segments + cost of move segments * work to move ratio
		const maxWorkSegmentsForCostLimit = Math.floor(
			this.getHarvesterEnergyBudget(source.room) /
				(BODYPART_COST[WORK] +
					BODYPART_COST[CARRY] +
					BODYPART_COST[MOVE] * cappedMoveRatio),
		);

		// Take the minimum of the three limits as the number of work segments to use
		const workSegments = Math.min(
			maxWorkSegmentsNeededForExtraction,
			maxWorkSegmentsForSizeLimit,
			maxWorkSegmentsForCostLimit,
		);

		const moveParts = workSegments * cappedMoveRatio;

		// Generate the body
		const body: BodyPartConstant[] = [];
		for (let i = 0; i < workSegments; i++) {
			body.push(WORK, CARRY);
		}
		for (let i = 0; i < moveParts; i++) {
			body.push(MOVE);
		}

		return body;
	}

	/**
	 * Energy a new harvester may cost.
	 * Normally the room's full capacity, but if the room has no harvesters left the extensions
	 * won't refill, so cap it at what the spawn can regenerate on its own to avoid a deadlock.
	 */
	private getHarvesterEnergyBudget(room: Room) {
		const hasHarvesters = (
			getCreepsByRole(ROLE_WORKER_CREEP) as WorkerCreep[]
		).some(
			(creep) =>
				creep.room.name === room.name &&
				creep.memory.targetTask === WORKER_TASK_HARVESTING,
		);
		if (hasHarvesters) {
			return room.energyCapacityAvailable;
		}
		return Math.max(
			room.energyAvailable,
			Math.min(SPAWN_ENERGY_CAPACITY, room.energyCapacityAvailable),
		);
	}

	/**
	 * Returns a curve that maps the time taken to deposit energy and return to the source
	 * to the ratio of MOVE parts per WORK part needed to achieve it
	 * Uses the function ratio = (n / time) + offset
	 * @param source (Id<Source>) The source to generate the curve for
	 */
	private getMoveRatioFromTimeFunction(sourceId: Id<Source>) {
		// If the source is new to the allocator, return a constant function that always returns 1.
		if (
			this.memory._sourceDepositTimes[sourceId] === undefined ||
			this.memory._sourceDepositTimes[sourceId].length === 0
		) {
			this.memory._sourceDepositTimes[sourceId] = [];
			return () => 1;
		}

		const sourceDepositTimes = Array.from(
			this.memory._sourceDepositTimes[sourceId],
		);
		sourceDepositTimes.sort((a, b) => a.moveRatio - b.moveRatio);

		let meanOffset = 0;
		let meanAmplitude = 0;
		let pairCount = 0;

		for (let i = 0; i < sourceDepositTimes.length - 1; i++) {
			const time = sourceDepositTimes[i].time;
			const nextTime = sourceDepositTimes[i + 1].time;
			const ratio = sourceDepositTimes[i].moveRatio;
			const nextRatio = sourceDepositTimes[i + 1].moveRatio;

			// Records with the same ratio don't describe how time changes with the ratio,
			// and records with the same time would divide by zero
			if (nextRatio === ratio || nextTime === time) {
				continue;
			}

			// This is a linear approximation of the curve. With enough data points, this should be good enough
			// Solving ratio = n / time + offset for two points:
			//   ratio * time = n + offset * time
			//   => offset = (r2*t2 - r1*t1) / (t2 - t1), n = t1 * (r1 - offset)
			const offset = (nextRatio * nextTime - ratio * time) / (nextTime - time);
			const amplitude = time * (ratio - offset);

			if (!Number.isFinite(offset) || !Number.isFinite(amplitude)) {
				continue;
			}

			meanOffset += offset;
			meanAmplitude += amplitude;
			pairCount++;
		}

		// Not enough distinct ratios to fit a curve yet
		if (pairCount === 0) {
			return () => 1;
		}

		meanOffset /= pairCount;
		meanAmplitude /= pairCount;

		return (depositTime: number) => meanAmplitude / depositTime + meanOffset;
	}

	/**
	 * Removes excess harvesters from a source, starting with the biggest
	 * without going below the minimum required harvesters
	 * @param source (Source) The source to remove harvesters from
	 * @param minEnergy (number) The minimum energy to harvest from the source
	 */
	protected removeExcessHarvesters(source: Source, minEnergy: number) {
		this.removeHarvestersOverSlotLimit(source);

		const currentEstimate = this.getEstimatedSourceExtractionPerCycle(
			source,
			WORKER_TASK_HARVESTING,
		);
		const excessCapacity = currentEstimate - minEnergy;
		const currentCreeps = this.getAssignedCreeps(
			source,
			WORKER_TASK_HARVESTING,
		);
		// Sort creeps by extraction rate from greatest to least
		currentCreeps.sort(
			(a, b) =>
				this.calculateTotalExtractionPerCycle(source, b) -
				this.calculateTotalExtractionPerCycle(source, a),
		);

		let capacityRemoved = 0;
		for (const creep of currentCreeps) {
			const extractionRate = this.calculateTotalExtractionPerCycle(
				source,
				creep,
			);
			if (capacityRemoved + extractionRate > excessCapacity) {
				break;
			}
			console.log(`Removing creep ${creep.name} from source ${source.id}`);
			creep.memory.targetSource = undefined;
			creep.memory.targetTask = undefined;
			capacityRemoved += extractionRate;
		}
	}

	/**
	 * Removes harvesters, starting with the smallest, until the source's
	 * harvesting slots can hold all of them.
	 * Every harvester occupies a slot for roughly the same share of its time,
	 * so keeping the biggest ones keeps the most energy per slot.
	 * @param source (Source) The source to remove harvesters from
	 */
	protected removeHarvestersOverSlotLimit(source: Source) {
		const totalSlots = this.getHarvestingSlots(source);
		let usedSlots = this.getUsedHarvestingSlots(source, WORKER_TASK_HARVESTING);
		if (usedSlots <= totalSlots + SLOT_EPSILON) {
			return;
		}

		const currentCreeps = this.getAssignedCreeps(
			source,
			WORKER_TASK_HARVESTING,
		);
		// Sort creeps by extraction rate from least to greatest
		currentCreeps.sort(
			(a, b) =>
				this.calculateTotalExtractionPerCycle(source, a) -
				this.calculateTotalExtractionPerCycle(source, b),
		);

		for (const creep of currentCreeps) {
			if (usedSlots <= totalSlots + SLOT_EPSILON) {
				break;
			}
			console.log(
				`Removing creep ${creep.name} from source ${source.id}: not enough room around the source`,
			);
			usedSlots -= this.getSlotOccupancy(source, this.getExtractionTime(creep));
			creep.memory.targetSource = undefined;
			creep.memory.targetTask = undefined;
		}
	}
}
