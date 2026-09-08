import { z } from 'zod';

/**
 * The payload `watchcat-agent` serves at `GET /v1/snapshot`.
 *
 * Validated rather than trusted: it arrives over the network, and a half-written or
 * version-skewed body must fail loudly here instead of writing NaN into the database. Unknown
 * keys pass through untouched, so a newer agent adding a field does not break an older watchcat.
 */
const finiteNumber = z.number().finite();
const byteCount = finiteNumber.nonnegative();

const cpuCounters = z.object({
  count: z.number().int().positive(),
  total: finiteNumber.nonnegative(),
  idle: finiteNumber.nonnegative(),
});

const memoryReading = z.object({
  totalBytes: byteCount,
  availableBytes: byteCount,
  freeBytes: byteCount,
  swapTotalBytes: byteCount,
  swapFreeBytes: byteCount,
});

const diskReading = z.object({
  path: z.string().min(1),
  device: z.string(),
  fstype: z.string(),
  totalBytes: byteCount,
  usedBytes: byteCount,
  availableBytes: byteCount,
});

const containerFacts = z.object({
  name: z.string().min(1),
  containerId: z.string().min(1),
  image: z.string(),
  state: z.string().min(1),
  health: z.string().min(1),
  startedAt: z.string().nullable(),
  restartCount: z.number().int().nonnegative(),
});

export const agentSnapshotSchema = z.object({
  protocolVersion: z.number().int().positive(),
  agent: z.object({
    version: z.string(),
    startedAt: z.string(),
    /** Optional so an agent from before 0003 still validates; it simply serves no logs. */
    accessLog: z
      .object({ path: z.string(), size: byteCount })
      .nullish()
      .transform((value) => value ?? null),
  }),
  at: z.string(),
  host: z.object({
    hostname: z.string(),
    uptimeSeconds: finiteNumber.nonnegative(),
    loadavg: z.tuple([finiteNumber, finiteNumber, finiteNumber]),
    cpu: cpuCounters.nullable(),
    memory: memoryReading.nullable(),
    disks: z.array(diskReading),
    diskErrors: z.array(z.object({ path: z.string(), error: z.string() })),
  }),
  containers: z.array(containerFacts).nullable(),
  containerError: z.string().nullable(),
});

/**
 * A page of raw access-log lines from an agent.
 *
 * `enabled: false` means the host serves no log — a configuration answer, not a failure, so it
 * comes back 200 and the caller checks one boolean.
 */
export const agentLogChunkSchema = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false), reason: z.string().optional() }),
  z.object({
    enabled: z.literal(true),
    path: z.string(),
    offset: byteCount,
    nextOffset: byteCount,
    size: byteCount,
    lines: z.array(z.string()),
    rotated: z.boolean(),
    skippedOversizedLine: z.boolean(),
    /** True while the file exists only in config; the agent is waiting for it to appear. */
    missing: z.boolean().optional(),
  }),
]);

export type AgentLogChunk = z.infer<typeof agentLogChunkSchema>;
export type AgentSnapshot = z.infer<typeof agentSnapshotSchema>;
export type AgentContainerFacts = z.infer<typeof containerFacts>;
export type AgentDiskReading = z.infer<typeof diskReading>;

/** The protocol this watchcat speaks. A newer major from an agent is refused, not guessed at. */
export const SUPPORTED_PROTOCOL_VERSION = 1;
