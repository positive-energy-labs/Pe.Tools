export type FanLoad =
  | { state: "unrated"; required: number | null }
  | { state: "rated"; required: number; available: number; ratio: number; over: boolean };

export function fanLoad(required: number | null, available: number | null): FanLoad {
  if (required == null || available == null || !(available > 0))
    return { state: "unrated", required };
  const ratio = required / available;
  return { state: "rated", required, available, ratio, over: ratio > 1 };
}
