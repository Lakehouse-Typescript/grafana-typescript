import { ResourceStoreError } from "./resource-store.js";

const maximumNestingDepth = 500;

/** Refuses values that are nested so deeply that code which walks them recursively would run out of stack. */
export function ensureNestingDepth(value: unknown): void {
  let level = [value];
  for (let depth = 0; level.length > 0; depth += 1) {
    if (depth > maximumNestingDepth) {
      throw new ResourceStoreError(400, "BadRequest", `Objects and arrays can be nested at most ${maximumNestingDepth} levels deep`);
    }
    level = level.flatMap((entry): unknown[] => entry && typeof entry === "object" ? Object.values(entry) : []);
  }
}
