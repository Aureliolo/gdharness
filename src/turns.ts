export class Turns<Key = undefined> {
  private readonly tails = new Map<Key | undefined, Promise<void>>();

  run<T>(task: () => Promise<T>, key?: Key): Promise<T> {
    const done = (this.tails.get(key) ?? Promise.resolve()).then(task);
    const forget = (): void => {
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    };
    const tail = done.then(forget, forget);
    this.tails.set(key, tail);
    return done;
  }

  get waiting(): number {
    return this.tails.size;
  }

  clear(): void {
    this.tails.clear();
  }
}
