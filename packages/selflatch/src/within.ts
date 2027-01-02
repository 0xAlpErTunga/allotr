/** What you give (wallets(), decoys(), rescueTo()) asks your own database, and one that hangs mustn't hold the watch for ever. */
export async function within<T>(job: () => T | Promise<T>, what: string, ms = 30_000): Promise<T> {
  let over: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([(async () => job())(), new Promise<never>((_, no) => (over = setTimeout(() => no(new Error(`${what} didn't answer in ${ms / 1000} seconds`)), ms)))]);
  } finally {
    clearTimeout(over);
  }
}
