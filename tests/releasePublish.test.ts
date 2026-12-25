import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = new URL("../scripts/release-publish.sh", import.meta.url).pathname;

// 子プロセスの git の起動は、混んだ計算機では既定の 5 秒に収まらないことがある
setDefaultTimeout(30_000);

/** sync_local が作業中のリポジトリへの git に付けるオプションを、スクリプトから読み出す。 */
async function localGitOptions(): Promise<string[]> {
  const script = await Bun.file(SCRIPT).text();
  const match = /local lg=\(git -C "\$repo_root" ([^)]*)\)/.exec(script);
  if (!match?.[1]) throw new Error("sync_local の lg が見つからない");
  return match[1].split(" ");
}

/**
 * git のフックから動かすと GIT_DIR や GIT_INDEX_FILE が継承され、`-C` を無視して
 * 作業中のリポジトリに init、commit、config を書き込むので、GIT_* をすべて外す。
 */
function git(cwd: string, args: string[]): string {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  return Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: {
      ...inherited,
      // 利用者の設定の hook や署名が混ざると、仕掛けと関係のないコマンドが動き、コミットも遅くなる
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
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

      git(repo, [...(await localGitOptions()), ...isAncestor]);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hook と fsmonitor を仕掛けられても、ref と index の更新でコマンドを実行しない", async () => {
    const dir = mkdtempSync(join(tmpdir(), "release-publish-"));
    try {
      const repo = join(dir, "repo");
      const hooks = join(dir, "hooks");
      const markers = { hook: join(dir, "hook-ran"), fsmonitor: join(dir, "fsmonitor-ran") };
      git(dir, ["init", "-q", repo]);
      writeFileSync(join(repo, "file"), "1");
      git(repo, ["add", "file"]);
      git(repo, ["commit", "-q", "-m", "base"]);
      mkdirSync(hooks);
      for (const [path, marker] of [
        [join(hooks, "reference-transaction"), markers.hook],
        [join(dir, "fsmonitor"), markers.fsmonitor],
      ] as const) {
        writeFileSync(path, `#!/bin/sh\ntouch '${marker}'\n`);
        chmodSync(path, 0o755);
      }
      git(repo, ["config", "core.hooksPath", hooks]);
      git(repo, ["config", "core.fsmonitor", join(dir, "fsmonitor")]);
      const update = (options: string[]): Record<string, boolean> => {
        git(repo, [...options, "update-ref", "refs/heads/updated", "HEAD"]);
        expect(git(repo, ["rev-parse", "refs/heads/updated"])).toBe(
          git(repo, ["rev-parse", "HEAD"]),
        );
        git(repo, [...options, "update-ref", "-d", "refs/heads/updated"]);
        git(repo, [...options, "reset", "--quiet", "--", "file"]);
        return { hook: existsSync(markers.hook), fsmonitor: existsSync(markers.fsmonitor) };
      };

      expect(update([])).toEqual({ hook: true, fsmonitor: true });
      for (const marker of Object.values(markers)) rmSync(marker);

      expect(update(await localGitOptions())).toEqual({ hook: false, fsmonitor: false });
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
      expect(git(repo, [...(await localGitOptions()), ...subject])).toBe("original");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
