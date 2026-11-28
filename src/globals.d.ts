/**
 * Globals the Screeps runtime provides that neither the ES lib nor @types/screeps declares.
 * Installed by /setup as src/globals.d.ts. A global script (no import/export), so these are ambient.
 *
 * `console` is declared as an interface + `var` (not `const`) so it merges cleanly with
 * @types/node when tsconfig.test.json adds "node" to `types`; the build config has no node
 * types and gets exactly this shape.
 */
interface Console {
	/** HTML-escaped by the server since 2026-01. */
	log(...args: unknown[]): void;
	/** Raw HTML output. Feature-detect it, and never pass it untrusted strings (creep names, signs, Memory). */
	logUnsafe?(...args: unknown[]): void;
}

declare var console: Console;
