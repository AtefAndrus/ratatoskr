/** 投稿 URL のホストとして使えるドメイン。x.com 以外は埋め込みを整形する外部サービス (FxEmbed 系)。 */
export const LINK_DOMAINS = ["x.com", "fixupx.com", "fixvx.com"] as const;
export type LinkDomain = (typeof LINK_DOMAINS)[number];

export function isLinkDomain(value: string): value is LinkDomain {
  return (LINK_DOMAINS as readonly string[]).includes(value);
}

export function isFxEmbedDomain(linkDomain: LinkDomain): boolean {
  return linkDomain !== "x.com";
}

/** x.com の投稿 URL をサーバー設定のドメインに差し替える。x.com 以外のホストはそのまま返す。 */
export function rewritePostUrl(postUrl: string, linkDomain: LinkDomain): string {
  if (linkDomain === "x.com") return postUrl;
  let parsed: URL;
  try {
    parsed = new URL(postUrl);
  } catch {
    return postUrl;
  }
  if (parsed.hostname !== "x.com" && parsed.hostname !== "www.x.com") return postUrl;
  parsed.hostname = linkDomain;
  return parsed.toString();
}
