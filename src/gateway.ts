import WebSocket from 'ws';
import { z } from 'zod';
import { parseMessage, type Message, type QQ } from './qq.ts';

const GROUP_AND_C2C_EVENT = 1 << 25;
const noRetry = new Set([4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915]);
const frame = z.object({
  op: z.int(),
  s: z.int().nonnegative().nullish(),
  t: z.string().nullish(),
  d: z.unknown().optional(),
});
const hello = z.object({ heartbeat_interval: z.int().positive().max(2_147_483_647) });
const groupEvents = new Set([
  'GROUP_ADD_ROBOT',
  'GROUP_DEL_ROBOT',
  'GROUP_MSG_REJECT',
  'GROUP_MSG_RECEIVE',
  'GROUP_MESSAGE_CREATE',
  'GROUP_AT_MESSAGE_CREATE',
]);
const identifier = z.string().regex(/^[\w-]{1,128}$/);
const groupData = z.object({
  group_openid: identifier,
  author: z
    .object({ member_openid: identifier.optional(), union_openid: z.string().optional() })
    .optional(),
});
const ready = z.object({ session_id: z.string().min(1) });

export type GatewayOptions = {
  open?: (url: string) => WebSocket;
  retryDelay?: (attempt: number) => number;
  allowGroupChat?: boolean;
  onGroup?: (group: string, event: string, member?: string, union?: string) => void;
};

function backoff(attempt: number) {
  return Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6)) + Math.random() * 1000;
}

export class Gateway {
  private qq: QQ;
  private receive: (message: Message) => void;
  private options: GatewayOptions;
  private session?: { id: string; seq: number };
  private socket?: WebSocket;
  private retry?: NodeJS.Timeout;
  private attempt = 0;
  private stopped = true;

  constructor(qq: QQ, receive: (message: Message) => void, options: GatewayOptions = {}) {
    this.qq = qq;
    this.receive = receive;
    this.options = options;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.socket?.terminate();
  }

  private reconnect(code?: number) {
    if (this.stopped) return;
    if (code && noRetry.has(code)) {
      console.error('QQ 网关拒绝连接，请检查机器人状态、权限与订阅配置后重启', code);
      return;
    }
    if (code === 4006 || code === 4007 || (code && code >= 4900 && code <= 4913)) {
      this.session = undefined;
    }
    const delay = (this.options.retryDelay ?? backoff)(this.attempt++);
    const ms = code === 4008 ? Math.max(delay, 10000) : delay;
    console.warn('QQ 网关断开，将重连', code ?? '获取接入点失败', Math.ceil(ms / 1000), '秒');
    this.retry = setTimeout(() => void this.connect(), ms);
  }

  private async connect() {
    try {
      const { url, token } = await this.qq.gateway();
      if (this.stopped) return;
      const ws =
        this.options.open?.(url) ??
        new WebSocket(url, {
          handshakeTimeout: 10000,
          maxPayload: 2 * 1024 * 1024,
          perMessageDeflate: false,
        });
      this.socket = ws;
      this.listen(ws, token);
    } catch {
      this.reconnect();
    }
  }

  private listen(ws: WebSocket, token: string) {
    let interval: NodeJS.Timeout | undefined;
    let awaitingAck = false;
    const deadline = setTimeout(() => ws.terminate(), 30000);
    const send = (op: number, d: unknown) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op, d }));
    };
    const beat = () => {
      send(1, this.session?.seq ?? null);
      awaitingAck = true;
    };

    ws.on('error', () => ws.terminate());
    ws.once('close', (code) => {
      clearTimeout(deadline);
      clearInterval(interval);
      this.socket = undefined;
      this.reconnect(code);
    });
    ws.on('message', (raw) => {
      if (this.stopped || ws.readyState !== WebSocket.OPEN) return;
      try {
        const packet = frame.parse(JSON.parse(raw.toString()));
        switch (packet.op) {
          case 10: {
            if (interval) return;
            const { heartbeat_interval } = hello.parse(packet.d);
            if (this.session) {
              send(6, { token, session_id: this.session.id, seq: this.session.seq });
            } else {
              send(2, { token, intents: GROUP_AND_C2C_EVENT, shard: [0, 1], properties: {} });
            }
            interval = setInterval(() => {
              if (awaitingAck) ws.terminate();
              else beat();
            }, heartbeat_interval);
            return;
          }
          case 1:
            // A server-requested beat can arrive immediately before a scheduled one.
            // Allow a full interval for its ACK without extending an existing deadline.
            if (!awaitingAck) interval?.refresh();
            beat();
            return;
          case 11:
            awaitingAck = false;
            return;
          case 9:
            this.session = undefined;
            ws.terminate();
            return;
          case 7:
            ws.terminate();
            return;
          case 0: {
            if (!interval || packet.s == null) throw new Error('Invalid dispatch');
            if (packet.t === 'READY') {
              this.session = { id: ready.parse(packet.d).session_id, seq: packet.s };
            }
            if (!this.session) throw new Error('Missing session');
            // QQ replays events before RESUMED. Advance only after the inbox has persisted the job.
            if (packet.t && groupEvents.has(packet.t) && this.options.onGroup) {
              const group = groupData.safeParse(packet.d);
              if (group.success)
                this.options.onGroup(
                  group.data.group_openid,
                  packet.t,
                  group.data.author?.member_openid,
                  group.data.author?.union_openid,
                );
            }
            const message = parseMessage(packet, this.options.allowGroupChat);
            if (message) this.receive(message);
            this.session.seq = Math.max(this.session.seq, packet.s);
            if (packet.t === 'READY' || packet.t === 'RESUMED') {
              clearTimeout(deadline);
              this.attempt = 0;
              console.log('QQ WebSocket 已就绪', packet.t);
            }
            return;
          }
        }
      } catch {
        console.warn('QQ 网关事件解析或入队失败，正在重连');
        ws.terminate();
      }
    });
  }
}
