interface Wait<Answer, Tag> {
  readonly resolve: (answer: Answer) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly tag: Tag | undefined;
}

export class PendingRequests<Id, Answer, Tag = undefined> {
  private readonly waits = new Map<Id, Wait<Answer, Tag>>();

  public wait(id: Id, withinMs: number, late: () => Error, tag?: Tag): Promise<Answer> {
    if (this.waits.has(id)) {
      throw new Error(`A request is already waiting under id ${String(id)}`);
    }
    return new Promise<Answer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waits.delete(id);
        reject(late());
      }, withinMs);
      this.waits.set(id, { resolve, reject, timer, tag });
    });
  }

  public answer(id: Id, answer: Answer): boolean {
    const wait = this.take(id);
    wait?.resolve(answer);
    return wait !== undefined;
  }

  public fail(id: Id, error: Error): boolean {
    const wait = this.take(id);
    wait?.reject(error);
    return wait !== undefined;
  }

  public drop(error: Error): void {
    const dropped = [...this.waits.values()];
    this.waits.clear();
    for (const wait of dropped) {
      clearTimeout(wait.timer);
      wait.reject(error);
    }
  }

  public waiting(): readonly (Tag | undefined)[] {
    return [...this.waits.values()].map((wait) => wait.tag);
  }

  private take(id: Id): Wait<Answer, Tag> | undefined {
    const wait = this.waits.get(id);
    if (wait === undefined) {
      return undefined;
    }
    this.waits.delete(id);
    clearTimeout(wait.timer);
    return wait;
  }
}

export function numbering(first = 1): () => number {
  let next = first;
  return () => next++;
}
