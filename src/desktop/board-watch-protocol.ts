export const boardWatchRetryMs = 1500;

export type BoardWatchRequest =
  | { action: "subscribe"; id: number; project: string }
  | { action: "unsubscribe"; id: number };

export type BoardWatchUpdate = { id: number; snapshot?: string };
