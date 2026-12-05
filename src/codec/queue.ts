
export interface RankedItem {
  rank: number;
  plane: number;
  block: { id: number };
}

/**
 * Max-heap ordered by rate-distortion rank, with deterministic tie breaks
 * (higher plane first, then lower block id). The tie break must stay stable
 * because archives are compared byte-for-byte across runs.
 */
export class PriorityQueue<T extends RankedItem> {
  private items: T[] = [];

  private prior(a: T, b: T): boolean {
    return a.rank > b.rank || (a.rank === b.rank &&
      (a.plane > b.plane || (a.plane === b.plane && a.block.id < b.block.id)));
  }

  add(item: T): void {
    let index = this.items.length;
    this.items.push(item);
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!this.prior(item, this.items[parent])) {
        break;
      }
      this.items[index] = this.items[parent];
      index = parent;
    }
    this.items[index] = item;
  }

  next(): T | undefined {
    if (!this.items.length) {
      return undefined;
    }
    const first = this.items[0];
    const last = this.items.pop()!;
    if (this.items.length) {
      let index = 0;
      while (2 * index + 1 < this.items.length) {
        const left = 2 * index + 1;
        const right = left + 1;
        const winner = right < this.items.length && this.prior(this.items[right], this.items[left]) ? right : left;
        if (!this.prior(this.items[winner], last)) {
          break;
        }
        this.items[index] = this.items[winner];
        index = winner;
      }
      this.items[index] = last;
    }
    return first;
  }
}
