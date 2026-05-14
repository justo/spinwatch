type Subscriber = (event: string, data: unknown) => void

export class EventStream {
  private subs = new Set<Subscriber>()

  subscribe(fn: Subscriber) {
    this.subs.add(fn)
    return () => this.subs.delete(fn)
  }

  emit(event: string, data: unknown) {
    for (const sub of this.subs) sub(event, data)
  }
}

export const stream = new EventStream()
