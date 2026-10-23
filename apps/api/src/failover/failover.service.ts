import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { AlertsService } from '../alerts/alerts.service.js';
import type { FailoverTargetConfig } from '../config/config.schema.js';
import { WatchcatConfigService } from '../config/config.service.js';
import { matchesAny } from '../docker/glob.js';
import { describeError, OutageClock } from '../hosts/outage.js';
import { HostsService } from '../hosts/hosts.service.js';
import { Route53Dns, type DnsClient } from './route53.js';

/** Open while a switch is waiting for the "Switch to DR" button (suggest mode). */
export const suggestedFingerprint = (record: string) => `failover:${record}:suggested`;
/** Open while the record points at DR. Carries the "Fail back" button. */
export const onDrFingerprint = (record: string) => `failover:${record}:dr`;
const errorFingerprint = (record: string) => `failover:${record}:error`;
/** Open while a switch is due but DR is not fit to take it. */
const drUnfitFingerprint = (record: string) => `failover:${record}:dr-unfit`;

const drContainersOf = (target: FailoverTargetConfig) => target.drContainers ?? target.containers;

export interface FailoverStatus {
  mode: 'off' | 'suggest' | 'auto';
  downForSeconds: number;
  unreachableForSeconds: number | null;
  targets: {
    record: string;
    host: string;
    drHost: string | null;
    containers: string[];
    drContainers: string[];
    primary: string;
    dr: string;
    /** Where watchcat last pointed the record. A change made by hand in Route53 shows at restart. */
    servingFrom: 'primary' | 'dr';
  }[];
}

/**
 * Moves a DNS record to the DR server when a container behind it stays down.
 *
 * The evidence is narrow on purpose. A poll the agent answered counts, and in it a watched
 * container that is not healthy, or is gone. A host that cannot be reached says nothing about
 * its containers, so it starts that clock over. With `unreachableForSeconds` it runs a second,
 * longer clock instead: a host silent that long is down for its users too (0005 was TK's own
 * link), and DR having to answer healthy rules out watchcat's side being the one cut off.
 *
 * Switching back is never automatic. TK's link flaps, and DR may have taken writes that someone
 * has to look at first. The "Fail back" button does it, and only once TK looks healthy again.
 */
@Injectable()
export class FailoverService implements OnModuleInit {
  private readonly logger = new Logger(FailoverService.name);
  private readonly clock: OutageClock;
  /** Since when each record's host has given no container list. Null: that never moves a record. */
  private readonly unreachableClock: OutageClock | null;
  /** Records known to point at DR, so `auto` does not rewrite the same value every poll. */
  private readonly onDr = new Set<string>();
  /** Whether every container behind a record was healthy in the latest poll that answered. */
  private readonly primaryHealthy = new Map<string, boolean>();
  /** DR's containers that were down in its latest poll that answered. Absent: not known. */
  private readonly drDown = new Map<string, string[]>();

  /** Overridable so a test needs no AWS. */
  dns: DnsClient | null;

  constructor(
    private readonly config: WatchcatConfigService,
    private readonly alerts: AlertsService,
    private readonly hosts: HostsService,
  ) {
    const { failover } = config;
    this.clock = new OutageClock(failover.downForSeconds * 1_000);
    this.unreachableClock =
      failover.unreachableForSeconds === undefined
        ? null
        : new OutageClock(failover.unreachableForSeconds * 1_000);
    this.dns = failover.route53 ? new Route53Dns(failover.route53) : null;
  }

  private get targets(): FailoverTargetConfig[] {
    return this.config.failover.mode === 'off' ? [] : this.config.failover.targets;
  }

  /** For the dashboard. Empty targets while `mode` is off. */
  get status(): FailoverStatus {
    const { mode, downForSeconds, unreachableForSeconds } = this.config.failover;
    return {
      mode,
      downForSeconds,
      unreachableForSeconds: unreachableForSeconds ?? null,
      targets: this.targets.map((target) => ({
        record: target.record,
        host: target.host,
        drHost: target.drHost ?? null,
        containers: target.containers,
        drContainers: drContainersOf(target),
        primary: target.primary,
        dr: target.dr,
        servingFrom: this.onDr.has(target.record) ? 'dr' : 'primary',
      })),
    };
  }

  onModuleInit(): void {
    // Not awaited: it asks Route53 and may raise alerts, and `listen()` must not wait on either.
    void this.start();
  }

  /** Reconciles alerts with config, then learns which records already point at DR. */
  async start(): Promise<void> {
    try {
      if (this.config.sourcePath !== null) {
        await this.alerts.resolveForRemovedTargets(
          'failover',
          this.targets.map((t) => t.record),
        );
      }
      if (this.targets.length === 0) return;

      this.checkTargets();
      if (!this.config.alerts.discordBot) {
        this.logger.warn(
          'failover is on but `alerts.discordBot` is not set, so there is no "Switch to DR" or ' +
            '"Fail back" button. Switching back means editing the record in Route53 by hand.',
        );
      }

      for (const target of this.targets) {
        if ((await this.dns?.current(target.record)) !== target.dr) continue;
        this.onDr.add(target.record);
        await this.raiseOnDr(target);
      }
      this.logger.log(
        `Failover (${this.config.failover.mode}) for ${this.targets.map((t) => t.record).join(', ')}` +
          (this.onDr.size > 0 ? `; on DR now: ${[...this.onDr].join(', ')}` : ''),
      );
    } catch (error) {
      this.logger.error(`Could not read the failover records: ${describeError(error)}`);
    }
  }

  /** A target that can never be observed would never fail over, silently. Say so at boot. */
  private checkTargets(): void {
    const hostNames = new Set(this.hosts.hosts.map((h) => h.name));
    const { include, exclude } = this.config.docker;
    for (const target of this.targets) {
      if (!hostNames.has(target.host)) {
        this.logger.error(
          `failover: ${target.record} names host "${target.host}", which is not in \`hosts\`. ` +
            'It will never fail over.',
        );
      }
      if (this.unreachableClock && target.drHost === undefined) {
        this.logger.warn(
          `failover: ${target.record} has no \`drHost\`, so ${target.host} being unreachable ` +
            "never moves it: nothing would show the fault is not on watchcat's side.",
        );
      }
      if (target.drHost !== undefined && !hostNames.has(target.drHost)) {
        this.logger.error(
          `failover: ${target.record} names DR host "${target.drHost}", which is not in ` +
            '`hosts`. DR will never look healthy, so it will never fail over.',
        );
      }
      const drNames = target.drHost ? drContainersOf(target) : [];
      for (const name of new Set([...target.containers, ...drNames])) {
        if (!matchesAny(name, include) || matchesAny(name, exclude)) {
          this.logger.error(
            `failover: ${target.record} depends on container "${name}", which ` +
              '`docker.include`/`exclude` leaves unwatched. It would always count as down.',
          );
        }
      }
    }
  }

  /**
   * One poll of `host` that the agent answered. `health` maps every watched container seen to
   * whether it is healthy; a container that is not in it has disappeared, which counts as down.
   * Never rejects: the Docker poll that calls this must not mistake a failover hiccup for the
   * host being unreachable.
   */
  async hostObserved(host: string, health: Map<string, boolean>): Promise<void> {
    for (const target of this.targets) {
      if (target.drHost === host) {
        this.drDown.set(
          target.record,
          drContainersOf(target).filter((name) => health.get(name) !== true),
        );
      }
      if (target.host !== host) continue;
      this.unreachableClock?.recovered(target.record);
      const down = target.containers.filter((name) => health.get(name) !== true);
      try {
        await this.judge(target, down);
      } catch (error) {
        this.logger.error(`failover: ${target.record}: ${describeError(error)}`);
      }
    }
  }

  /**
   * A poll of `host` that answered but told nothing about containers — its agent reports none,
   * or watchcat failed after the answer. The host is there, so both clocks start over.
   */
  hostBlind(host: string): void {
    this.forget(host);
    for (const target of this.targets) {
      if (target.host === host) this.unreachableClock?.recovered(target.record);
    }
  }

  /**
   * A poll of `host` that got no container list: the agent did not answer, or its Docker daemon
   * did not. The container clock starts over; the unreachable clock, if set, runs on, and once
   * it is past moves every record on `host` that has a `drHost`. Never rejects, like
   * `hostObserved`.
   */
  async hostUnreachable(host: string): Promise<void> {
    this.forget(host);
    const clock = this.unreachableClock;
    const seconds = this.config.failover.unreachableForSeconds;
    if (!clock || seconds === undefined) return;
    for (const target of this.targets) {
      if (target.host !== host || target.drHost === undefined) continue;
      if (!clock.failed(target.record) || this.onDr.has(target.record)) continue;
      try {
        await this.due(target, `${host} unreachable`, seconds);
      } catch (error) {
        this.logger.error(`failover: ${target.record}: ${describeError(error)}`);
      }
    }
  }

  /** Nothing is known about `host`'s containers any more. */
  private forget(host: string): void {
    for (const target of this.targets) {
      if (target.drHost === host) this.drDown.delete(target.record);
      if (target.host !== host) continue;
      this.clock.recovered(target.record);
      this.primaryHealthy.delete(target.record);
    }
  }

  private async judge(target: FailoverTargetConfig, down: string[]): Promise<void> {
    const { record } = target;
    if (down.length === 0) {
      this.primaryHealthy.set(record, true);
      this.clock.recovered(record);
      const back = `${target.host} is healthy again; ${record} stayed where it was.`;
      await this.alerts.resolve(suggestedFingerprint(record), back);
      await this.alerts.resolve(drUnfitFingerprint(record), back);
      return;
    }

    this.primaryHealthy.set(record, false);
    if (!this.clock.failed(record) || this.onDr.has(record)) return;

    const what = `${down.map((name) => `${target.host}/${name}`).join(', ')} down`;
    await this.due(target, what, this.config.failover.downForSeconds);
  }

  /** A switch is due because `what` has held for `seconds`: make it, or offer it. */
  private async due(target: FailoverTargetConfig, what: string, seconds: number): Promise<void> {
    const { record } = target;
    if (!(await this.drIsFit(target, what))) return;
    if (this.config.failover.mode === 'auto') {
      await this.switchToDr(record, what);
      return;
    }

    await this.alerts.raise({
      kind: 'failover',
      targetKey: record,
      severity: 'critical',
      title: `${record}: ${what} — switch to DR?`,
      message:
        `${what} for ${seconds}s or more.\n` +
        `"Switch to DR" points \`${record}\` at ${target.dr} (now ${target.primary}). ` +
        'Nothing changes until it is pressed.',
      fingerprint: suggestedFingerprint(record),
      state: 'suggested',
    });
  }

  /**
   * Whether DR may take the record. Without `drHost` nothing is known and the switch goes ahead,
   * as before DR was watched. With it, DR has to have answered its latest poll with every
   * container up: moving users from a broken primary to a broken standby helps nobody, and
   * hides the second outage behind the first.
   */
  private async drIsFit(target: FailoverTargetConfig, what: string): Promise<boolean> {
    if (target.drHost === undefined) return true;
    const { record, drHost } = target;
    const drDown = this.drDown.get(record);
    if (drDown !== undefined && drDown.length === 0) {
      await this.alerts.resolve(drUnfitFingerprint(record), `${drHost} is healthy again.`);
      return true;
    }

    const why =
      drDown === undefined
        ? `watchcat cannot reach ${drHost} right now`
        : `${drDown.map((name) => `${drHost}/${name}`).join(', ')} down there too`;
    await this.alerts.raise({
      kind: 'failover',
      targetKey: record,
      severity: 'critical',
      title: `${record}: ${what}, and DR is not fit to take it`,
      message:
        `A switch to DR is due, but ${why}, so ${record} stays on ${target.host}.\n` +
        `It switches on the first poll that shows ${drHost} healthy.`,
      fingerprint: drUnfitFingerprint(record),
      state: drDown === undefined ? 'unreachable' : 'down',
    });
    return false;
  }

  /** Points the record at DR. Returns what happened, written for the person who asked. */
  async switchToDr(record: string, why = 'switched from Discord'): Promise<string> {
    const target = this.targets.find((t) => t.record === record);
    if (!target || !this.dns) return `${record} is not a failover target any more.`;

    try {
      await this.dns.point(record, target.dr, this.config.failover.ttl);
    } catch (error) {
      await this.alerts.raise({
        kind: 'failover',
        targetKey: record,
        severity: 'critical',
        title: `Could not switch ${record} to DR`,
        message: `Route53 refused the change: ${describeError(error)}\n${record} still points where it did.`,
        fingerprint: errorFingerprint(record),
      });
      return `Route53 refused the change, so ${record} did not move: ${describeError(error)}`;
    }

    this.onDr.add(record);
    this.logger.warn(`failover: ${record} -> ${target.dr} (${why})`);
    await this.alerts.resolve(errorFingerprint(record), `${record} switched to DR.`);
    await this.alerts.resolve(suggestedFingerprint(record), `Switched ${record} to DR.`);
    await this.raiseOnDr(target, why);
    return `Pointed **${record}** at DR (${target.dr}). Resolvers pick it up within the TTL.`;
  }

  /** Points the record back at the primary, but only while the primary looks healthy. */
  async failBack(record: string): Promise<string> {
    const target = this.targets.find((t) => t.record === record);
    if (!target || !this.dns) return `${record} is not a failover target any more.`;

    if (this.primaryHealthy.get(record) !== true) {
      return (
        `The latest poll of ${target.host} did not show ${target.containers.join(', ')} all ` +
        `healthy, so ${record} stays on DR. Try again once it does.`
      );
    }

    try {
      await this.dns.point(record, target.primary, this.config.failover.ttl);
    } catch (error) {
      return `Route53 refused the change, so ${record} stays on DR: ${describeError(error)}`;
    }
    this.onDr.delete(record);
    this.logger.warn(`failover: ${record} -> ${target.primary} (failed back)`);
    await this.alerts.resolve(onDrFingerprint(record), `${record} points at ${target.host} again.`);
    return `Pointed **${record}** back at ${target.host} (${target.primary}).`;
  }

  private async raiseOnDr(target: FailoverTargetConfig, why?: string): Promise<void> {
    // A warning, not a critical: the outage itself is already paged by the container alert, and
    // this one stays open for as long as DR serves — a reminder, not a page every half hour.
    await this.alerts.raise({
      kind: 'failover',
      targetKey: target.record,
      severity: 'warning',
      title: `${target.record} is served from DR (${target.dr})`,
      message:
        (why ? `Switched because: ${why}.\n` : '') +
        `watchcat never switches back on its own. Press "Fail back" once ${target.host} is ` +
        'healthy and anything DR wrote in the meantime is dealt with.',
      fingerprint: onDrFingerprint(target.record),
      state: 'dr',
    });
  }
}
