/** 投げられた値を、記録と表示に使う 1 つの文字列にする。 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
