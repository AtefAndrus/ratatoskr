import { cpSync, lstatSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { $ } from "bun";

const args = process.argv.slice(2);
const targets = args.filter((arg) => arg.startsWith("src/"));
const tests = args.filter((arg) => !arg.startsWith("src/"));
if (args.length && !targets.length) throw new Error("Specify a source file under src/");
const root = join(import.meta.dir, "..");
// bun test がテストとして実行するファイル名。
const testFile = /[._](test|spec)\.[cm]?[jt]sx?$/;
const copy = mkdtempSync(join(tmpdir(), "ratatoskr-mutation-"));
try {
  const listed = await $`git ls-files -co --exclude-standard -z`.cwd(root).text();
  const files = listed.split("\0").filter(
    (path) =>
      path &&
      // 複写先の mise.toml は信頼されていないので、mise の shim から起動する node が止まる。
      // .env は、秘密情報を一時ディレクトリに置かないために複写しない。
      path !== "mise.toml" &&
      !/(^|\/)\.env(?!\.example$)/.test(path) &&
      lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile(),
  );
  for (const test of tests) {
    if (!files.includes(test)) throw new Error(`Unknown test: ${test}`);
  }
  for (const path of files) {
    if (tests.length && testFile.test(path) && !tests.includes(path)) continue;
    cpSync(join(root, path), join(copy, path));
  }
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"));
  const { PATH, HOME, JOBS } = process.env;
  const objects = (
    await $`git rev-parse --path-format=absolute --git-path objects`.cwd(root).text()
  ).trim();
  const run = $.cwd(copy).env({
    PATH: `${join(process.execPath, "..")}:${PATH}`,
    HOME,
  });
  await run`git init -q`;
  await Bun.write(join(copy, ".git/objects/info/alternates"), `${objects}\n`);
  // Mutator は壊す箇所を Git の差分でしか選べないので、指定した行だけを空にした基準を作る。
  const sources = new Map<string, string[]>();
  if (!targets.length) {
    const base = (await $`git merge-base origin/main HEAD`.cwd(root).text()).trim();
    await run`git read-tree ${base}`;
    await run`git add -N src`;
  } else {
    await run`git add src`;
    for (const target of targets) {
      const match = /^(src\/[^:]+?)(?::(\d+)-(\d+))?$/.exec(target);
      const [, path = "", from, to] = match ?? [];
      if (!files.includes(path)) throw new Error(`Invalid target: ${target}`);
      const lines = sources.get(path) ?? (await Bun.file(join(root, path)).text()).split("\n");
      sources.set(path, lines);
      const start = Number(from ?? 1);
      const end = Number(to ?? lines.length);
      if (start < 1 || end < start || start > lines.length) throw new Error(target);
      lines.fill("", start - 1, end);
    }
    for (const [path, lines] of sources) {
      await Bun.write(join(copy, path), lines.join("\n"));
      await run`git add -- ${path}`;
      cpSync(join(root, path), join(copy, path));
    }
  }
  const tree = (await run`git write-tree`.text()).trim();
  await run`node node_modules/@mizchi/mutator/dist/cli.js --runner bun --since ${tree} -j ${JOBS ?? 6} --max-workers 8 --reporter text --reporter json --report-dir ${join(root, "tmp/mutation")}`;
} finally {
  rmSync(copy, { recursive: true, force: true });
}
