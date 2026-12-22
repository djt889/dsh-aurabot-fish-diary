// The subset of Chromium exposed to a managed profile.
export interface Page {
  once(event: 'close', fn: () => void): void
  url(): string
  isClosed(): boolean
  goto(url: string, options: object): Promise<{ status(): number } | null>
  bringToFront(): Promise<void>
  evaluate<R>(fn: () => R): Promise<Awaited<R>>
  evaluate<T, R>(fn: (input: T) => R, input: T): Promise<Awaited<R>>
  evaluate(script: string): Promise<unknown>
  waitForSelector(selector: string, options?: object): Promise<unknown>
  $(selector: string): Promise<{ screenshot(options: object): Promise<string> } | null>
}
export interface Browser {
  once(event: 'disconnected', fn: () => void): void
  pages(): Promise<Page[]>
  newPage(): Promise<Page>
  close(): Promise<void>
}
