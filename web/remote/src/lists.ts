import type { RemotePage, RemoteSnapshot } from "./types";

// The PC sends long lists as a first page inside an event, then further pages tagged with that
// event's batch number. These put the pages together, refusing any that don't follow on.

export type ListName = RemotePage["list"] | "accounts";
export const ALL_LISTS: ListName[] = ["accounts", "groups", "favourites", "instances", "metrics", "crashes", "bulkItems"];

/** No list is kept longer than this. */
export const MAX_LIST_ITEMS = 10_000;

/** A page added on, or null when it doesn't start where the list ends. `truncated` says the list hit
 * `MAX_LIST_ITEMS` and the rest was left off. */
export type Appended<T> = { items: T[]; truncated: boolean } | null;

export function appendPage<T>(list: T[], offset: number, page: T[]): Appended<T> {
  if (list.length >= MAX_LIST_ITEMS && offset >= MAX_LIST_ITEMS) return { items: list, truncated: true };
  if (offset !== list.length) return null;
  const room = MAX_LIST_ITEMS - list.length;
  if (page.length > room) return { items: [...list, ...page.slice(0, room)], truncated: true };
  return { items: [...list, ...page], truncated: false };
}

/** The snapshot with `page` added to the list it belongs to, or null if it doesn't follow on. */
export function withPage(snapshot: RemoteSnapshot, offset: number, page: RemotePage): { snapshot: RemoteSnapshot; truncated: boolean } | null {
  const add = <K extends "groups" | "favourites" | "instances" | "metrics" | "crashes">(key: K, items: RemoteSnapshot[K]) => {
    const added = appendPage(snapshot[key] as unknown[], offset, items as unknown[]);
    return added && { snapshot: { ...snapshot, [key]: added.items } as RemoteSnapshot, truncated: added.truncated };
  };
  switch (page.list) {
    case "groups":
      return add("groups", page.items);
    case "favourites":
      return add("favourites", page.items);
    case "instances":
      return add("instances", page.items);
    case "metrics":
      return add("metrics", page.items);
    case "crashes":
      return add("crashes", page.items);
    case "bulkItems": {
      const batch = snapshot.bulkProgress;
      const added = batch && appendPage(batch.items, offset, page.items);
      return added ? { snapshot: { ...snapshot, bulkProgress: { ...batch, items: added.items } }, truncated: added.truncated } : null;
    }
  }
}

/** Which batch each list's current first page came from. */
export class Batches {
  private current: Partial<Record<ListName, number>> = {};

  /** These lists now start with the first pages of `batch`. */
  started(batch: number, lists: ListName[]) {
    for (const list of lists) this.current[list] = batch;
  }

  /** Whether a page of `batch` belongs to `list` as it stands. */
  belongs(list: ListName, batch: number): boolean {
    return this.current[list] === batch;
  }
}
