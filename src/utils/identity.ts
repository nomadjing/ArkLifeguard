/** Assigns stable, monotonic numeric IDs to object references without retaining them strongly. */
export class ObjectIdMap<T extends object = object> {
    private readonly ids = new WeakMap<T, number>();
    private nextId = 1;

    get(value: T): number {
        let id = this.ids.get(value);
        if (!id) {
            id = this.nextId++;
            this.ids.set(value, id);
        }
        return id;
    }
}

/** Computes an unsigned 32-bit FNV-1a hash of a string. */
export function hashString(value: string): number {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index++) {
        hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
    }
    return hash >>> 0;
}
