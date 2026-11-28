// Canary: a runtime (value) import cycle a -> b -> a. The engine's require throws on this
// ("Circular reference to module 'a'"), so `biome lint cycle` MUST report noImportCycles and exit 1.
import { b } from "./b";

export function a(): number {
	return b() + 1;
}
