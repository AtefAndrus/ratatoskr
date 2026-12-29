import { spyOn } from "bun:test";

type Reply = (message: Record<string, unknown>, socket: FakeAutopushSocket) => void;

/** AutoPush のサーバーにつながった WebSocket の代わり。クライアントが送った文を `reply` に渡して応答させる。 */
export class FakeAutopushSocket extends EventTarget {
  readyState: number = WebSocket.OPEN;
  readonly sent: Array<Record<string, unknown>> = [];
  closedWith: number | undefined;

  constructor(private readonly reply: Reply) {
    super();
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }

  send(text: string): void {
    const message = JSON.parse(text) as Record<string, unknown>;
    this.sent.push(message);
    queueMicrotask(() => this.reply(message, this));
  }

  receive(message: object): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }

  disconnect(code: number, reason: string): void {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }

  close(code?: number): void {
    this.closedWith = code;
    this.readyState = WebSocket.CLOSED;
  }
}

/** `run` の中で開かれる WebSocket を偽物に替え、開かれたものを順に渡す。 */
export async function withFakeAutopush(
  reply: Reply,
  run: (sockets: FakeAutopushSocket[]) => Promise<void>,
): Promise<void> {
  const sockets: FakeAutopushSocket[] = [];
  const { OPEN, CONNECTING, CLOSED } = WebSocket;
  const webSocket = spyOn(globalThis, "WebSocket").mockImplementation((() => {
    const socket = new FakeAutopushSocket(reply);
    sockets.push(socket);
    return socket;
  }) as never);
  if (!("OPEN" in webSocket)) Object.assign(webSocket, { OPEN, CONNECTING, CLOSED });
  try {
    await run(sockets);
  } finally {
    webSocket.mockRestore();
  }
}
