// 依 key 排隊：同一個 key 的工作一次只執行一個，不同 key 互不影響
const tails = new Map<string, Promise<unknown>>();

/** 排隊執行 fn。fn 內不可再等待同一個 key 的工作，否則會一直等待自己 */
export function runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const result = (tails.get(key) ?? Promise.resolve()).then(fn);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return result;
}
