import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = new URL("../scripts/release-publish.sh", import.meta.url).pathname;

// 子プロセスの git の起動は、混んだ計算機では既定の 5 秒に収まらないことがある
setDefaultTimeout(30_000);

const RELEASED_FILES = ["CHANGELOG.md", "package.json"];

/** sync_local が作業中のリポジトリへの git に付けるオプションを、スクリプトから読み出す。 */
async function localGitOptions(): Promise<string[]> {
  const script = await Bun.file(SCRIPT).text();
  const match = /local lg=\(git -C "\$repo_root" ([^)]*)\)/.exec(script);
  if (!match?.[1]) throw new Error("sync_local の lg が見つからない");
  return match[1].split(/\s+/);
}

/**
 * git のフックから動かすと GIT_DIR や GIT_INDEX_FILE が継承され、`-C` を無視して
 * 作業中のリポジトリに init、commit、config を書き込むので、GIT_* をすべて外す。
 */
function gitEnvironment(): Record<string, string | undefined> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  return {
    ...inherited,
    // 利用者の設定の hook や署名が混ざると、仕掛けと関係のないコマンドが動き、コミットも遅くなる
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
}

function git(cwd: string, args: string[], options: string[] = []): string {
  return Bun.spawnSync(["git", "-C", cwd, ...options, ...args], {
    env: gitEnvironment(),
    stdout: "pipe",
    stderr: "pipe",
  })
    .stdout.toString()
    .trim();
}

// これを知らない古い git では、sync_local は何も反映せずに警告を出すだけなので、守りを確認する対象が無い
const supportsNoLazyFetch =
  Bun.spawnSync(["git", "--no-lazy-fetch", "version"], { stdout: "ignore", stderr: "ignore" })
    .exitCode === 0;

describe.skipIf(!supportsNoLazyFetch)("release-publish.sh の sync_local", () => {
  test("origin を promisor remote にされても、欠けた追跡ブランチの祖先判定で remote のコマンドを実行しない", async () => {
    const dir = mkdtempSync(join(tmpdir(), "release-publish-"));
    try {
      const repo = join(dir, "repo");
      const marker = join(dir, "marker");
      git(dir, ["init", "-q", repo]);
      git(repo, ["commit", "-q", "--allow-empty", "-m", "base"]);
      // 遅延取得が起きると ext:: のコマンドがマーカーを作る
      git(repo, ["config", "core.repositoryformatversion", "1"]);
      git(repo, ["config", "extensions.partialClone", "origin"]);
      git(repo, ["config", "remote.origin.promisor", "true"]);
      git(repo, ["config", "remote.origin.url", `ext::sh -c touch% ${marker}`]);
      git(repo, ["config", "protocol.ext.allow", "always"]);
      const missing = "1".repeat(40);
      await Bun.write(join(repo, ".git/packed-refs"), `${missing} refs/remotes/origin/main\n`);
      const isAncestor = ["merge-base", "--is-ancestor", missing, "HEAD"];

      // オプションなしでは遅延取得でコマンドが実行されることを確かめ、この組み立てが攻撃を再現していると示す
      git(repo, isAncestor);
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);

      git(repo, isAncestor, await localGitOptions());
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("手元の設定にコマンドを仕掛けられても、実行せずに main、タグ、index を揃える", async () => {
    const dir = mkdtempSync(join(tmpdir(), "release-publish-"));
    try {
      const release = prepareRelease(dir);
      const commands = plantCommands(dir, release.repo);

      await syncLocal(release, { guarded: false });
      expect(commands.filter((path) => existsSync(path))).toEqual(commands);

      const guarded = prepareRelease(join(dir, "guarded"));
      const plantedAgain = plantCommands(join(dir, "guarded"), guarded.repo);

      expect(await syncLocal(guarded)).toBe("");
      expect(plantedAgain.filter((path) => existsSync(path))).toEqual([]);
      expect(stateOf(guarded.repo)).toEqual(syncedState(guarded));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["--local", { "hook.planted.event": "reference-transaction", "hook.planted.command": "touch" }],
    ["--local", { "filter.planted.clean": "touch" }],
    ["--local", { "lfs.extension.planted.clean": "touch" }],
    ["--worktree", { "filter.planted.clean": "touch" }],
  ])("手元の設定 (%s) に %o があれば、何も変えずに知らせる", async (scope, settings) => {
    const dir = mkdtempSync(join(tmpdir(), "release-publish-"));
    try {
      const release = prepareRelease(dir);
      const marker = join(dir, "ran");
      writeFileSync(join(release.repo, ".git/info/attributes"), "* filter=planted\n");
      git(release.repo, ["config", "extensions.worktreeConfig", "true"]);
      for (const [key, value] of Object.entries(settings)) {
        const command = value === "touch" ? `touch '${marker}'` : value;
        git(release.repo, ["config", scope, key, command]);
      }
      const before = stateOf(release.repo);

      expect(await syncLocal(release)).toContain(`(${Object.keys(settings).join(" ")})`);
      expect(existsSync(marker)).toBe(false);
      expect(stateOf(release.repo)).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hook が利用者の設定にだけあれば、止めずに手元を揃える", async () => {
    const dir = mkdtempSync(join(tmpdir(), "release-publish-"));
    try {
      const release = prepareRelease(dir);
      const settings = join(dir, "gitconfig");
      git(dir, ["config", "--file", settings, "hook.own.event", "reference-transaction"]);
      const marker = join(dir, "ran");
      git(dir, ["config", "--file", settings, "hook.own.command", `touch '${marker}'`]);
      // 設定で足す hook を知らない古い git では、どこでも動かない
      git(release.repo, ["update-ref", "refs/probe", "HEAD"], ["-c", `include.path=${settings}`]);
      const runs = existsSync(marker);
      rmSync(marker, { force: true });

      expect(await syncLocal(release, { userConfig: settings })).toBe("");
      expect(existsSync(marker)).toBe(runs);
      expect(stateOf(release.repo)).toEqual(syncedState(release));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("手元に基準のコミットが無ければ、何も変えずに揃え方を知らせる", async () => {
    const dir = mkdtempSync(join(tmpdir(), "release-publish-"));
    try {
      const release = prepareRelease(dir);
      const other = join(dir, "empty");
      git(dir, ["init", "-q", "-b", "main", other]);

      expect(await syncLocal({ ...release, repo: other })).toContain("git fetch --tags");
      expect(git(other, ["for-each-ref"])).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refs/replace でコミットを差し替えられても、元のコミットを読む", async () => {
    const dir = mkdtempSync(join(tmpdir(), "release-publish-"));
    try {
      const repo = join(dir, "repo");
      git(dir, ["init", "-q", repo]);
      git(repo, ["commit", "-q", "--allow-empty", "-m", "original"]);
      const original = git(repo, ["rev-parse", "HEAD"]);
      git(repo, ["commit", "-q", "--allow-empty", "-m", "replacement"]);
      git(repo, ["replace", original, "HEAD"]);
      const subject = ["log", "-1", "--format=%s", original];

      expect(git(repo, subject)).toBe("replacement");
      expect(git(repo, subject, await localGitOptions())).toBe("original");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

interface Release {
  repo: string;
  work: string;
  base: string;
  commit: string;
}

/** リリースコミットを push した直後の状態。`work` はコミットを組み立てた一時リポジトリ、`repo` は手元のリポジトリである。 */
function prepareRelease(dir: string): Release {
  const [repo, work, publisher] = [join(dir, "repo"), join(dir, "work"), join(dir, "publisher")];
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main", repo]);
  for (const file of RELEASED_FILES) writeFileSync(join(repo, file), "old\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", base]);
  git(dir, ["clone", "-q", repo, publisher]);
  for (const root of [repo, publisher]) {
    for (const file of RELEASED_FILES) writeFileSync(join(root, file), "new\n");
  }
  git(publisher, ["commit", "-q", "-a", "-m", "release"]);
  git(dir, ["clone", "-q", "--bare", publisher, work]);
  return { repo, work, base, commit: git(publisher, ["rev-parse", "HEAD"]) };
}

/** 手元のリポジトリを揃える間に git が実行しうるコマンドを設定に仕掛け、実行されたときに作られるファイルを返す。 */
function plantCommands(dir: string, repo: string): string[] {
  const names = ["hooks-path", "fsmonitor", "pager"];
  const touch = (name: string): string => `touch '${join(dir, `ran-${name}`)}'`;
  const hooks = join(dir, "hooks");
  mkdirSync(hooks);
  for (const [path, name] of [
    [join(hooks, "reference-transaction"), "hooks-path"],
    [join(dir, "fsmonitor"), "fsmonitor"],
  ] as const) {
    writeFileSync(path, `#!/bin/sh\n${touch(name)}\n`);
    chmodSync(path, 0o755);
  }
  git(repo, ["config", "core.hooksPath", hooks]);
  git(repo, ["config", "core.fsmonitor", join(dir, "fsmonitor")]);
  git(repo, ["config", "pager.update-ref", `${touch("pager")}; cat`]);
  return names.map((name) => join(dir, `ran-${name}`));
}

/** スクリプトの `sync_local` をそのまま動かし、表示した文を返す。`guarded: false` では守りを外す。 */
async function syncLocal(
  { repo, work, base, commit }: Release,
  { guarded = true, userConfig }: { guarded?: boolean; userConfig?: string } = {},
): Promise<string> {
  const script = await Bun.file(SCRIPT).text();
  let functions = ["g", "sync_local"]
    .map((name) => new RegExp(`^${name}\\(\\) \\{\\n[^]*?^\\}$`, "m").exec(script)?.[0])
    .join("\n");
  if (!guarded) {
    functions = functions.replace(/local lg=\([^)]*\)/, 'local lg=(git -C "$repo_root")');
  }
  // ページャーは端末でだけ動くので、端末につないで動かす
  let output = "";
  const decoder = new TextDecoder();
  const closed = Promise.withResolvers<void>();
  const child = Bun.spawn(
    ["bash", "-c", `set -euo pipefail\n${functions}\nsync_local "$1" "$2"`, "sync", commit, base],
    {
      env: {
        ...gitEnvironment(),
        ...(userConfig === undefined ? {} : { GIT_CONFIG_GLOBAL: userConfig }),
        repo_root: repo,
        work,
        tag: "v1.0.0",
      },
      terminal: {
        data: (_terminal, chunk) => {
          output += decoder.decode(chunk, { stream: true });
        },
        exit: () => closed.resolve(),
      },
    },
  );
  await child.exited;
  await closed.promise;
  child.terminal?.close();
  return output;
}

function stateOf(repo: string): Record<string, string> {
  return {
    main: git(repo, ["--no-replace-objects", "rev-parse", "refs/heads/main"]),
    tracking: git(repo, ["rev-parse", "refs/remotes/origin/main"]),
    tag: git(repo, ["rev-parse", "refs/tags/v1.0.0"]),
    index: git(repo, ["ls-files", "--stage", "--", ...RELEASED_FILES]),
  };
}

function syncedState({ work, commit }: Release): Record<string, string> {
  const blobs = RELEASED_FILES.map((file) => git(work, ["rev-parse", `${commit}:${file}`]));
  return {
    main: commit,
    tracking: commit,
    tag: commit,
    index: RELEASED_FILES.map((file, index) => `100644 ${blobs[index]} 0\t${file}`).join("\n"),
  };
}
