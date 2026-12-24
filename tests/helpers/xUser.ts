/** X のユーザー照会の応答。フォロー、通知、リポストの通知は、`overrides` に無ければどれも同じ値にする。 */
export function userResponse(
  enabled: boolean,
  overrides: { following?: boolean; notifications?: boolean; wantRetweets?: boolean } = {},
): object {
  return {
    data: {
      user: {
        result: {
          rest_id: "42",
          core: { screen_name: "example", name: "Example Account" },
          relationship_perspectives: { following: overrides.following ?? enabled },
          legacy: {
            notifications: overrides.notifications ?? enabled,
            want_retweets: overrides.wantRetweets ?? enabled,
          },
        },
      },
    },
  };
}
