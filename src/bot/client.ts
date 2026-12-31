import { ActivityType, Client, GatewayIntentBits, RESTEvents } from "discord.js";

import packageJson from "../../package.json";

export function createBotClient(): Client {
  // 投稿 URL の送信と Slash Command だけなので Guilds intent のみを使う。
  const client = new Client({
    intents: [GatewayIntentBits.Guilds],
    // ClientUser#setActivity では IDENTIFY 時の presence が更新されないため、
    // 再セッション後に表示が消える。ClientOptions 側に持たせて毎回の IDENTIFY に載せる。
    presence: {
      activities: [{ name: `v${packageJson.version}`, type: ActivityType.Watching }],
    },
  });
  client.rest.on(RESTEvents.Response, (request, response) => {
    if (response.status !== 401 || !request.data.auth) return;
    // @discordjs/rest は応答イベントの後でトークンを消すため、ここで同期的に戻しても次の再送に使えない。
    setImmediate(() => {
      if (client.token) client.rest.setToken(client.token);
    });
  });
  return client;
}
