import { Injectable, Logger } from '@nestjs/common';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { watchcatConfigSchema, type WatchcatConfig } from './config.schema.js';

const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

const CANDIDATE_PATHS = [
  process.env.WATCHCAT_CONFIG,
  '/etc/watchcat/watchcat.yml',
  resolve(process.cwd(), 'watchcat.yml'),
  resolve(process.cwd(), '../../watchcat.yml'),
].filter((p): p is string => Boolean(p));

/**
 * Replaces `${VAR}` and `${VAR:-fallback}` inside strings.
 *
 * A string that consists only of placeholders which all resolve to nothing yields `undefined`,
 * and the caller drops the key. That is what lets `slack: { webhookUrl: "${SLACK_WEBHOOK_URL}" }`
 * mean "Slack is off" when the variable is unset, instead of failing URL validation.
 */
function interpolate(node: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof node === 'string') {
    let sawPlaceholder = false;
    const out = node.replace(PLACEHOLDER, (_match, name: string, fallback?: string) => {
      sawPlaceholder = true;
      return env[name] ?? fallback ?? '';
    });
    return sawPlaceholder && out.trim() === '' ? undefined : out;
  }

  if (Array.isArray(node)) {
    return node.map((item) => interpolate(item, env)).filter((item) => item !== undefined);
  }

  if (node && typeof node === 'object') {
    const entries = Object.entries(node as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    for (const [key, value] of entries) {
      const resolved = interpolate(value, env);
      if (resolved !== undefined) out[key] = resolved;
    }
    // An object emptied out by unresolved placeholders is itself dropped, so the cascade
    // reaches optional parents like `alerts.slack`.
    if (entries.length > 0 && Object.keys(out).length === 0) return undefined;
    return out;
  }

  return node;
}

@Injectable()
export class WatchcatConfigService {
  private readonly logger = new Logger(WatchcatConfigService.name);
  readonly config: WatchcatConfig;
  readonly sourcePath: string | null;
  readonly loadedAt = new Date();

  constructor() {
    this.sourcePath = CANDIDATE_PATHS.find((path) => existsSync(path)) ?? null;

    let raw: unknown = {};
    if (this.sourcePath) {
      raw = parseYaml(readFileSync(this.sourcePath, 'utf8')) ?? {};
      this.logger.log(`Loaded config from ${this.sourcePath}`);
    } else {
      this.logger.warn(
        `No watchcat.yml found (looked in: ${CANDIDATE_PATHS.join(', ')}). ` +
          'Running with defaults — no SSL or traffic targets are configured.',
      );
    }

    const parsed = watchcatConfigSchema.safeParse(interpolate(raw, process.env) ?? {});
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `  - ${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('\n');
      throw new Error(`Invalid watchcat config (${this.sourcePath ?? 'defaults'}):\n${detail}`);
    }

    this.config = parsed.data;
  }

  get alerts() {
    return this.config.alerts;
  }
  get ssl() {
    return this.config.ssl;
  }
  get docker() {
    return this.config.docker;
  }
  get system() {
    return this.config.system;
  }
  get traffic() {
    return this.config.traffic;
  }
  get failover() {
    return this.config.failover;
  }
}
