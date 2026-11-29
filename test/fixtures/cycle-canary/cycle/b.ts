// Canary: the other half of the runtime cycle (see a.ts).
import { a } from "./a";

export function b(): number {
	return typeof a === "function" ? 1 : 0;
}
