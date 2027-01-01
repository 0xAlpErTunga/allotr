/** What the watch keeps between rounds and over a restart: small texts under a name. Losing it is no disaster: the watch then starts anew. */
export type State = {
  get(space: string, key: string): string | undefined;
  set(space: string, key: string, value: string): void;
  delete(space: string, key: string): void;
  keys(space: string): string[];
};
