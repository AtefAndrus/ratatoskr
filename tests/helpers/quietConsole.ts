// CI では消さない。落ちたときに、ログを出してもう一度動かす手間が大きいため。手元で見るときは `CI=1 bun test <file>` で動かす。
if (process.env.CI === undefined) {
  for (const level of ["debug", "info", "warn", "error"] as const) {
    console[level] = () => undefined;
  }
}
