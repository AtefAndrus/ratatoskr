/** X のユーザー照会の応答。フォロー、通知、リポストの通知を、どれも同じ値にする。 */
export function userResponse(enabled: boolean): object {
  return {
    data: {
      user: {
        result: {
          rest_id: "42",
          core: { screen_name: "example", name: "Example Account" },
          relationship_perspectives: { following: enabled },
          legacy: { notifications: enabled, want_retweets: enabled },
        },
      },
    },
  };
}
