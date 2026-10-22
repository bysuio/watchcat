import {
  ChangeResourceRecordSetsCommand,
  ListResourceRecordSetsCommand,
  Route53Client,
} from '@aws-sdk/client-route-53';
import type { FailoverConfig } from '../config/config.schema.js';

/** The two things failover asks of DNS. An interface so the tests need no AWS. */
export interface DnsClient {
  /** The address the record's A value holds now, or null when the name has no A record. */
  current(record: string): Promise<string | null>;
  /** Points the record at one address, creating it if needed. */
  point(record: string, ip: string, ttl: number): Promise<void>;
}

/** Route53 answers with a trailing dot and may escape `*`; compare names in one form. */
function sameName(a: string, b: string): boolean {
  const norm = (name: string) => name.replace(/\.$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/**
 * Route53 over its API. Both calls are free; only the hosted zone itself is billed.
 *
 * The IAM user needs `route53:ListResourceRecordSets` and `route53:ChangeResourceRecordSets` on
 * this one hosted zone and nothing else (docs/configuration.md#failover).
 */
export class Route53Dns implements DnsClient {
  private readonly client: Route53Client;
  private readonly zoneId: string;

  constructor(route53: NonNullable<FailoverConfig['route53']>) {
    // Route53 is a global service whose API lives in us-east-1.
    this.client = new Route53Client({
      region: 'us-east-1',
      credentials: {
        accessKeyId: route53.accessKeyId,
        secretAccessKey: route53.secretAccessKey,
      },
    });
    this.zoneId = route53.hostedZoneId;
  }

  async current(record: string): Promise<string | null> {
    const { ResourceRecordSets = [] } = await this.client.send(
      new ListResourceRecordSetsCommand({
        HostedZoneId: this.zoneId,
        StartRecordName: record,
        StartRecordType: 'A',
        MaxItems: 1,
      }),
    );
    // The listing starts at the name, and returns the next one when the name has no A record.
    const set = ResourceRecordSets[0];
    if (!set || set.Type !== 'A' || !set.Name || !sameName(set.Name, record)) return null;
    return set.ResourceRecords?.[0]?.Value ?? null;
  }

  async point(record: string, ip: string, ttl: number): Promise<void> {
    await this.client.send(
      new ChangeResourceRecordSetsCommand({
        HostedZoneId: this.zoneId,
        ChangeBatch: {
          Comment: `watchcat failover: ${record} -> ${ip}`,
          Changes: [
            {
              Action: 'UPSERT',
              ResourceRecordSet: {
                Name: record,
                Type: 'A',
                TTL: ttl,
                ResourceRecords: [{ Value: ip }],
              },
            },
          ],
        },
      }),
    );
  }
}
