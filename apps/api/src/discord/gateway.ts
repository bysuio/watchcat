/**
 * The smallest Discord gateway client that receives button presses: connect, identify, keep the
 * heartbeat, reconnect when the connection drops.
 *
 * Not discord.js, because the server this runs on has 764 MB of memory and this needs a fraction
 * of what that library does — no cache, no intents, no voice, no sharding. Node's built-in
 * WebSocket carries it. Sessions are never resumed: after a drop it identifies afresh, and a
 * press made during the gap fails visibly in Discord ("This interaction failed"), which is the
 * honest outcome for something that was not received.
 */

export const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';

const Op = {
  Dispatch: 0,
  Heartbeat: 1,
  Identify: 2,
  Reconnect: 7,
  InvalidSession: 9,
  Hello: 10,
  HeartbeatAck: 11,
} as const;

/**
 * Close codes that no reconnect can fix: a bad token, or a request this client would send the
 * same way again. Retrying those only spends the daily identify budget.
 */
const FATAL_CLOSE_CODES = new Map<number, string>([
  [4004, 'the bot token was rejected'],
  [4010, 'invalid shard'],
  [4011, 'sharding required'],
  [4012, 'invalid API version'],
  [4013, 'invalid intents'],
  [4014, 'disallowed intents'],
]);

/** Our own close code for "reconnect, please" — anything but 1000, which ends a session. */
const RECONNECT = 4000;

const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 5 * 60_000;

/** The part of a WebSocket this client uses, so a test can stand in for the network. */
export interface GatewaySocket {
  send(data: string): void;
  close(code?: number): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
}

interface Payload {
  op: number;
  d: unknown;
  s?: number | null;
  t?: string | null;
}

interface Logger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export class DiscordGateway {
  private socket: GatewaySocket | null = null;
  private seq: number | null = null;
  private heartbeat: ReturnType<typeof setTimeout> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private acked = true;
  private failures = 0;
  private stopped = true;

  constructor(
    private readonly token: string,
    private readonly onInteraction: (interaction: unknown) => void,
    private readonly logger: Logger,
    private readonly connect: (url: string) => GatewaySocket = (url) =>
      new WebSocket(url) as unknown as GatewaySocket,
  ) {}

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000);
  }

  private open(): void {
    this.retry = null;
    this.seq = null;
    this.acked = true;
    const socket = this.connect(GATEWAY_URL);
    this.socket = socket;
    socket.onmessage = (event) => {
      if (socket !== this.socket) return;
      let payload: Payload;
      try {
        payload = JSON.parse(String(event.data)) as Payload;
      } catch {
        this.logger.warn('Discord sent a gateway frame that is not JSON; ignored.');
        return;
      }
      this.receive(socket, payload);
    };
    socket.onclose = (event) => this.closed(socket, event.code);
  }

  private receive(socket: GatewaySocket, payload: Payload): void {
    if (typeof payload.s === 'number') this.seq = payload.s;

    switch (payload.op) {
      case Op.Hello: {
        const interval = (payload.d as { heartbeat_interval: number }).heartbeat_interval;
        this.beatEvery(socket, interval);
        // No intents: button presses reach a bot whatever it subscribes to, and asking for
        // nothing keeps Discord from streaming the guild's messages at a small server.
        socket.send(
          JSON.stringify({
            op: Op.Identify,
            d: {
              token: this.token,
              intents: 0,
              properties: { os: 'linux', browser: 'watchcat', device: 'watchcat' },
            },
          }),
        );
        return;
      }
      case Op.HeartbeatAck:
        this.acked = true;
        return;
      case Op.Heartbeat:
        this.sendHeartbeat(socket);
        return;
      case Op.Reconnect:
      case Op.InvalidSession:
        socket.close(RECONNECT);
        return;
      case Op.Dispatch:
        if (payload.t === 'READY') {
          this.failures = 0;
          const user = (payload.d as { user?: { username?: string } }).user;
          this.logger.log(`Connected to Discord as ${user?.username ?? 'the bot'}.`);
        } else if (payload.t === 'INTERACTION_CREATE') {
          this.onInteraction(payload.d);
        }
        return;
    }
  }

  /**
   * Heartbeats on Discord's interval. The first one waits a random part of it, as Discord asks,
   * so a fleet of clients restarting together does not beat in step. A beat that finds the last
   * one unanswered means the connection is dead without having closed — reconnect.
   */
  private beatEvery(socket: GatewaySocket, interval: number): void {
    if (this.heartbeat) clearTimeout(this.heartbeat);
    const tick = (): void => {
      if (socket !== this.socket) return;
      if (!this.acked) {
        this.logger.warn('Discord stopped answering heartbeats; reconnecting.');
        socket.close(RECONNECT);
        return;
      }
      this.sendHeartbeat(socket);
      this.heartbeat = setTimeout(tick, interval);
    };
    this.heartbeat = setTimeout(tick, Math.floor(interval * Math.random()));
  }

  private sendHeartbeat(socket: GatewaySocket): void {
    this.acked = false;
    socket.send(JSON.stringify({ op: Op.Heartbeat, d: this.seq }));
  }

  private closed(socket: GatewaySocket, code: number): void {
    if (socket !== this.socket) return;
    this.socket = null;
    this.clearTimers();
    if (this.stopped) return;

    const fatal = FATAL_CLOSE_CODES.get(code);
    if (fatal) {
      this.logger.error(
        `Discord closed the connection for good (${code}: ${fatal}). Alert buttons will not ` +
          'work until this is fixed and watchcat restarts.',
      );
      return;
    }

    // Doubling from 5 s to 5 min: quick after a blip, and still well inside the 1,000
    // identifies a day Discord allows when the network is down for hours.
    const delay = Math.min(FIRST_RETRY_MS * 2 ** this.failures, MAX_RETRY_MS);
    this.failures += 1;
    if (code !== RECONNECT) {
      this.logger.warn(`Discord connection closed (${code}); retrying in ${delay / 1_000}s.`);
    }
    this.retry = setTimeout(() => this.open(), delay);
    this.retry.unref?.();
  }

  private clearTimers(): void {
    if (this.heartbeat) clearTimeout(this.heartbeat);
    if (this.retry) clearTimeout(this.retry);
    this.heartbeat = null;
    this.retry = null;
  }
}
