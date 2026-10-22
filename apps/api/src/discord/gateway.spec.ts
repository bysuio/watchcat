import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscordGateway, type GatewaySocket } from './gateway.js';

class FakeSocket implements GatewaySocket {
  sent: { op: number; d: unknown }[] = [];
  closedWith: number | null = null;
  onmessage: GatewaySocket['onmessage'] = null;
  onclose: GatewaySocket['onclose'] = null;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as { op: number; d: unknown });
  }
  close(code?: number): void {
    this.closedWith = code ?? 1000;
  }
  /** What Discord sends. */
  push(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
  /** Discord (or the network) ending the connection. */
  drop(code: number): void {
    this.onclose?.({ code });
  }
}

function harness() {
  const sockets: FakeSocket[] = [];
  const interactions: unknown[] = [];
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const gateway = new DiscordGateway(
    'bot-token',
    (interaction) => interactions.push(interaction),
    logger,
    () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  );
  return { gateway, sockets, interactions, logger };
}

describe('DiscordGateway', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('identifies with no intents after Hello, then heartbeats on the interval', () => {
    const { gateway, sockets } = harness();
    gateway.start();
    const socket = sockets[0];

    socket.push({ op: 10, d: { heartbeat_interval: 40_000 } });
    expect(socket.sent[0]).toMatchObject({ op: 2, d: { token: 'bot-token', intents: 0 } });

    socket.push({ op: 0, t: 'READY', s: 1, d: { user: { username: 'watchcat' } } });
    vi.advanceTimersByTime(20_000); // the jittered first beat
    expect(socket.sent.at(-1)).toEqual({ op: 1, d: 1 });

    socket.push({ op: 11, d: null });
    vi.advanceTimersByTime(40_000);
    expect(socket.sent.filter((p) => p.op === 1)).toHaveLength(2);
  });

  it('hands button presses to the callback', () => {
    const { gateway, sockets, interactions } = harness();
    gateway.start();
    sockets[0].push({ op: 0, t: 'INTERACTION_CREATE', s: 2, d: { id: 'i1' } });
    sockets[0].push({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { id: 'm1' } });
    expect(interactions).toEqual([{ id: 'i1' }]);
  });

  it('reconnects when a heartbeat goes unanswered', () => {
    const { gateway, sockets } = harness();
    gateway.start();
    sockets[0].push({ op: 10, d: { heartbeat_interval: 40_000 } });

    vi.advanceTimersByTime(20_000); // beat, no ack
    vi.advanceTimersByTime(40_000); // next beat finds it unanswered
    expect(sockets[0].closedWith).toBe(4000);

    sockets[0].drop(4000);
    vi.advanceTimersByTime(5_000);
    expect(sockets).toHaveLength(2);
  });

  it('backs off between failed connections, and resets once one succeeds', () => {
    const { gateway, sockets } = harness();
    gateway.start();

    sockets[0].drop(1006);
    vi.advanceTimersByTime(5_000);
    expect(sockets).toHaveLength(2);

    sockets[1].drop(1006);
    vi.advanceTimersByTime(5_000);
    expect(sockets).toHaveLength(2); // now 10 s
    vi.advanceTimersByTime(5_000);
    expect(sockets).toHaveLength(3);

    sockets[2].push({ op: 0, t: 'READY', s: 1, d: {} });
    sockets[2].drop(1006);
    vi.advanceTimersByTime(5_000);
    expect(sockets).toHaveLength(4);
  });

  it('gives up on a rejected token instead of retrying it forever', () => {
    const { gateway, sockets, logger } = harness();
    gateway.start();
    sockets[0].drop(4004);
    vi.advanceTimersByTime(10 * 60_000);
    expect(sockets).toHaveLength(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/token was rejected/));
  });

  it('reconnects when Discord asks it to', () => {
    const { gateway, sockets } = harness();
    gateway.start();
    sockets[0].push({ op: 7, d: null });
    expect(sockets[0].closedWith).toBe(4000);
  });

  it('stays down after stop()', () => {
    const { gateway, sockets } = harness();
    gateway.start();
    gateway.stop();
    expect(sockets[0].closedWith).toBe(1000);
    sockets[0].drop(1000);
    vi.advanceTimersByTime(10 * 60_000);
    expect(sockets).toHaveLength(1);
  });
});
