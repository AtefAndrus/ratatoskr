export interface TimePage {
  until: string;
  before?: number;
}

export function recentPageSql(
  select: string,
  timeColumn: string,
  idColumn: string,
  timeField: string,
  page?: TimePage,
): string {
  const order = `ORDER BY ${timeField} DESC, id DESC LIMIT $limit`;
  if (page === undefined) return `${select} ${order}`;
  const older = `${select} AND ${timeColumn} < $until`;
  if (page.before === undefined) return `${older} ${order}`;

  // OR でつなぐと時刻と id を同じ索引で絞れる場合も、SQLite は時刻でしか絞れない。
  return `${select} AND ${timeColumn} = $until AND ${idColumn} < $before
          UNION ALL ${older} ${order}`;
}
