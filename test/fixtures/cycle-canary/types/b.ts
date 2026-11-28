// Canary: the other half of the type-only cycle (see a.ts).
import type { A } from "./a";

export interface B {
	a?: A;
}
