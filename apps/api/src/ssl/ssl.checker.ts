import { connect, type PeerCertificate } from 'node:tls';

export interface CertInspection {
  ok: boolean;
  issuer?: string;
  subject?: string;
  altNames?: string;
  notBefore?: Date;
  notAfter?: Date;
  daysLeft?: number;
  /** Populated when the chain does not validate, e.g. `CERT_HAS_EXPIRED`, `SELF_SIGNED_CERT`. */
  chainError?: string;
  /** Populated when we could not get a certificate at all (DNS, refused, timeout). */
  error?: string;
}

const DAY_MS = 86_400_000;

/** Certificate name fields are `string | string[]` when a DN repeats an attribute. */
function nameOf(subject: PeerCertificate['subject'] | undefined): string | undefined {
  if (!subject) return undefined;
  const value = subject.CN ?? subject.O;
  if (Array.isArray(value)) return value[0];
  return value ?? undefined;
}

/**
 * Opens a TLS connection and reports the leaf certificate.
 *
 * `rejectUnauthorized` is off on purpose: an already-expired or self-signed certificate would
 * abort the handshake, and that certificate's expiry date is precisely what we need to report.
 * Validation is still performed — the outcome is surfaced as `chainError` instead of an
 * exception, so the dashboard can distinguish "expiring soon" from "not trusted".
 */
export function inspectCertificate(
  host: string,
  port: number,
  options: { serverName?: string; timeoutMs: number },
): Promise<CertInspection> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: CertInspection) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    const socket = connect({
      host,
      port,
      servername: options.serverName ?? host,
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1'],
    });

    socket.setTimeout(options.timeoutMs);
    socket.on('timeout', () =>
      finish({ ok: false, error: `timed out after ${options.timeoutMs}ms` }),
    );
    socket.on('error', (error: Error) => finish({ ok: false, error: error.message }));

    socket.on('secureConnect', () => {
      const cert = socket.getPeerCertificate(false);

      if (!cert || Object.keys(cert).length === 0) {
        finish({ ok: false, error: 'server presented no certificate' });
        return;
      }

      const notBefore = new Date(cert.valid_from);
      const notAfter = new Date(cert.valid_to);
      if (Number.isNaN(notAfter.getTime())) {
        finish({ ok: false, error: `unparseable validity window: ${cert.valid_to}` });
        return;
      }

      const chainError = socket.authorized
        ? undefined
        : ((socket as { authorizationError?: Error | string }).authorizationError?.toString() ??
          'certificate chain not trusted');

      finish({
        ok: true,
        issuer: nameOf(cert.issuer),
        subject: nameOf(cert.subject),
        altNames: cert.subjectaltname,
        notBefore: Number.isNaN(notBefore.getTime()) ? undefined : notBefore,
        notAfter,
        daysLeft: Math.floor((notAfter.getTime() - Date.now()) / DAY_MS),
        chainError,
      });
    });
  });
}
