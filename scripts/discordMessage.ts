import { loadEnvFile } from "../src/config";

const DISCORD_API = "https://discord.com/api/v10";
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_AROUND = 10;
const MAX_AROUND = 100;
const CONTENT_FIELDS = ["content", "embeds", "attachments", "components"] as const;
const USAGE =
  "使用方法: bun run scripts/discordMessage.ts <メッセージの URL> [--around <1-100>] [--token-env <環境変数名>]";

export interface DiscordMessageArguments {
  channelId: string;
  messageId: string;
  around: number;
  tokenEnv: string;
}

export function parseArguments(args: readonly string[]): DiscordMessageArguments {
  const [link, ...options] = args;
  const match = link?.match(
    /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/\d+\/(\d+)\/(\d+)\/?$/,
  );
  const channelId = match?.[1];
  const messageId = match?.[2];
  if (channelId === undefined || messageId === undefined) throw new Error(USAGE);
  let around = DEFAULT_AROUND;
  let tokenEnv = "DISCORD_TOKEN";
  for (let index = 0; index < options.length; index += 2) {
    const value = options[index + 1];
    if (value === undefined) throw new Error(USAGE);
    if (options[index] === "--around") around = Number(value);
    else if (options[index] === "--token-env") tokenEnv = value;
    else throw new Error(USAGE);
  }
  if (!Number.isInteger(around) || around < 1 || around > MAX_AROUND) throw new Error(USAGE);
  // 変数名はエラー文に出す。名前の代わりに Token の値を渡されたとき、それを出さないよう先に弾く。
  if (!/^[A-Z][A-Z0-9_]*$/.test(tokenEnv)) throw new Error(USAGE);
  return { channelId, messageId, around, tokenEnv };
}

/** 指定したメッセージと前後の発言を古い順に返す。埋め込みの中身は指定したメッセージだけに付ける。 */
export async function readMessages(
  { channelId, messageId, around, tokenEnv }: DiscordMessageArguments,
  token: string,
  fetchImplementation: typeof fetch = fetch,
): Promise<Record<string, unknown>[]> {
  const response = await fetchImplementation(
    `${DISCORD_API}/channels/${channelId}/messages?around=${messageId}&limit=${around}`,
    {
      headers: { Authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    throw new Error(
      `${tokenEnv} の Bot では読めません: HTTP ${response.status} ${await response.text()}`,
    );
  }
  const body: unknown = await response.json();
  if (!Array.isArray(body) || !body.every(isRecord)) {
    throw new Error("Discord の応答がメッセージの一覧ではありません");
  }
  const target = body.find((message) => message.id === messageId);
  if (target === undefined) {
    throw new Error(
      `メッセージ ${messageId} が見つかりません。削除されたか、${tokenEnv} の Bot に「メッセージ履歴を読む」の権限がありません`,
    );
  }
  // Message Content Intent の無い Bot には、Discord がほかの送信者の本文や埋め込みを空にして 200 を返す。
  // See: https://docs.discord.com/developers/events/gateway#message-content-intent
  if (CONTENT_FIELDS.every((field) => isEmpty(target[field]))) {
    throw new Error(
      `メッセージ ${messageId} の中身が空で返りました。${tokenEnv} の Bot で Message Content Intent が有効かを確認してください`,
    );
  }
  return body.toReversed().map((message) => {
    const embeds = Array.isArray(message.embeds) ? message.embeds : [];
    const isTarget = message === target;
    return {
      target: isTarget,
      id: message.id,
      timestamp: message.timestamp,
      editedTimestamp: message.edited_timestamp,
      author: isRecord(message.author) ? message.author.username : null,
      flags: message.flags,
      content: message.content,
      embedCount: embeds.length,
      ...(isTarget ? { embeds } : {}),
    };
  });
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

if (import.meta.main) {
  try {
    loadEnvFile();
    const parsed = parseArguments(process.argv.slice(2));
    const token = process.env[parsed.tokenEnv]?.trim();
    if (!token) throw new Error(`環境変数 ${parsed.tokenEnv} がありません`);
    process.stdout.write(`${JSON.stringify(await readMessages(parsed, token), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
