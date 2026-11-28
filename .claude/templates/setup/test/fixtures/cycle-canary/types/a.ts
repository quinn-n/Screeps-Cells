// Canary: a type-only cycle. `import type` is erased by tsc, so there is no runtime edge;
// with ignoreTypes:true, `biome lint types` MUST exit 0.
import type { B } from "./b";

export interface A {
	b?: B;
}
