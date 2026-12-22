export function xSnowflakeTimestampMs(postId: string): number | null {
  if (!/^\d+$/.test(postId)) return null;
  const timestamp = (BigInt(postId) >> 22n) + 1_288_834_974_657n;
  const milliseconds = Number(timestamp);
  return Number.isSafeInteger(milliseconds) ? milliseconds : null;
}

export function createdAtFromPostId(postId: string): string | null {
  const milliseconds = xSnowflakeTimestampMs(postId);
  return milliseconds === null ? null : new Date(milliseconds).toISOString();
}
