import { isIP, connect as netConnect } from 'node:net';
import type { Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { ConnectionOptions, TLSSocket } from 'node:tls';
import {
  describeCertificate,
  formatFingerprint,
  isUpstreamError,
  validateUpstreamTls,
} from '@zorma/connector-sdk';
import type { ObservedCertificate, UpstreamTls } from '@zorma/connector-sdk';
import type { ImapTransport, ImapTransportSocket } from 'imapflow';
import { EmailError } from './errors.ts';
import type { EmailProtocol } from './errors.ts';

/**
 * Certificate policy for the IMAP and SMTP connections. Semantics equal the SDK's
 * `createUpstreamDispatcher`:
 * - `system`: default trust store, hostname checked.
 * - `custom_ca`: only the given CA(s), hostname checked.
 * - `pinned`: only a leaf whose SHA-256 equals the pin; chain, hostname and expiry are not checked.
 * - `insecure`: no verification.
 *
 * Every handshake runs with `rejectUnauthorized: false` and is judged by {@link TlsPolicy.verify}
 * on the `secureConnect` of the socket, before the socket is handed to the protocol library (or,
 * for SMTP STARTTLS, before `login()` is called). Node's native rejection destroys the socket
 * before its certificate can be read, so the presented certificate could not be shown to the
 * admin for STARTTLS without a second connection; judging the socket ourselves keeps the
 * certificate of the very handshake that failed. For `system` and `custom_ca` the decision is
 * still Node's own: `socket.authorized` is the result of OpenSSL's chain verification against the
 * configured trust store plus `checkServerIdentity` for the host, exactly what
 * `rejectUnauthorized: true` would act on. Resumed sessions are refused outright (Node skips the
 * hostname check for them and they may not expose the certificate); no TLS session is ever
 * offered for resumption because no `session` is passed to `tls.connect`.
 *
 * Nothing process-wide is touched: no `NODE_TLS_REJECT_UNAUTHORIZED`, no global agent, no default
 * CA change.
 */
export interface TlsPolicy {
  /** The validated, normalised setting. */
  readonly tls: UpstreamTls;
  /** `tls.connect` options for a connection to `host` (also used for STARTTLS upgrades). */
  connectOptions(host: string): ConnectionOptions;
  /**
   * Judges a completed handshake. Returns the leaf certificate, throws `EmailError('tls_error')`
   * (with the certificate when there is one) when the policy refuses it.
   */
  verify(socket: TLSSocket, protocol: EmailProtocol): ObservedCertificate;
}

const PROTOCOL_NAME: Record<EmailProtocol, string> = { imap: 'IMAP', smtp: 'SMTP' };

/** Certificate fields for `EmailError.details`. */
export function certificateDetails(cert: ObservedCertificate): Record<string, unknown> {
  return {
    issuer: cert.issuer,
    subject: cert.subject,
    fingerprint_sha256: cert.fingerprintSha256,
    valid_to: cert.validTo,
  };
}

/** `issuer "…", subject "…", SHA-256 AA:BB:…` for messages shown to the admin. */
export function certificateText(cert: ObservedCertificate): string {
  return `issuer "${cert.issuer}", subject "${cert.subject}", SHA-256 ${formatFingerprint(cert.fingerprintSha256)}`;
}

function tlsFailure(
  protocol: EmailProtocol,
  message: string,
  reason: string,
  certificate: ObservedCertificate | undefined,
): EmailError {
  return new EmailError('tls_error', message, {
    protocol,
    certificate,
    details: { reason, ...(certificate ? certificateDetails(certificate) : {}) },
  });
}

/** Validates the setting (SDK `validateUpstreamTls`) and builds the policy for both servers. */
export function createTlsPolicy(input: UpstreamTls): TlsPolicy {
  let tls: UpstreamTls;
  try {
    tls = validateUpstreamTls(input);
  } catch (err) {
    throw new EmailError(
      'internal',
      `Instance configuration error: ${isUpstreamError(err) ? err.message : 'invalid TLS setting'}`,
    );
  }
  const mode = tls.mode;
  const pin = tls.fingerprintSha256;
  const ca = tls.caPem;

  return {
    tls,
    connectOptions(host) {
      return {
        host,
        // SNI only for DNS names; for an IP literal Node checks the certificate against `host`.
        ...(isIP(host) ? {} : { servername: host }),
        ...(mode === 'custom_ca' ? { ca } : {}),
        rejectUnauthorized: false,
      };
    },
    verify(socket, protocol) {
      const name = PROTOCOL_NAME[protocol];
      const x509 = socket.getPeerX509Certificate();
      const cert = x509 ? describeCertificate(x509) : undefined;
      if (socket.isSessionReused()) {
        throw tlsFailure(
          protocol,
          `The ${name} server resumed a TLS session; the certificate could not be checked.`,
          'SESSION_REUSED',
          cert,
        );
      }
      if (!cert) {
        throw tlsFailure(
          protocol,
          `The ${name} server presented no certificate.`,
          'NO_CERTIFICATE',
          undefined,
        );
      }
      switch (mode) {
        case 'insecure':
          return cert;
        case 'pinned':
          if (cert.fingerprintSha256 === pin) return cert;
          throw tlsFailure(
            protocol,
            `The ${name} server certificate does not match the pinned fingerprint. An administrator has to check the instance TLS settings.`,
            'PIN_MISMATCH',
            cert,
          );
        case 'system':
        case 'custom_ca': {
          if (socket.authorized === true) return cert;
          const raw = socket.authorizationError as unknown;
          const reason =
            typeof raw === 'string'
              ? raw
              : raw instanceof Error
                ? ((raw as { code?: string }).code ?? raw.message)
                : 'verification failed';
          throw tlsFailure(
            protocol,
            `The ${name} server certificate is not trusted (${reason}). An administrator has to check the instance TLS settings.`,
            reason,
            cert,
          );
        }
        default:
          throw tlsFailure(protocol, `Unknown TLS mode for the ${name} server.`, 'TLS_MODE', cert);
      }
    },
  };
}

export interface ConnectTlsOptions {
  host: string;
  port: number;
  protocol: EmailProtocol;
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * Opens an implicit-TLS connection and resolves with the socket only once {@link TlsPolicy.verify}
 * accepted the certificate; nothing has been written to the server at that point except the TLS
 * handshake. Rejects with the raw node error for network failures (for `classify.ts`), with an
 * `EmailError('tls_error')` for a refused certificate, `timeout` or `cancelled`.
 */
export function connectTls(
  policy: TlsPolicy,
  options: ConnectTlsOptions,
): Promise<{ socket: TLSSocket; certificate: ObservedCertificate }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(
        new EmailError('cancelled', 'The request was cancelled.', { protocol: options.protocol }),
      );
      return;
    }
    const socket = tlsConnect({ ...policy.connectOptions(options.host), port: options.port });
    let done = false;
    const finish = (
      err: unknown,
      value?: { socket: TLSSocket; certificate: ObservedCertificate },
    ) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.removeListener('error', onError);
      if (err !== undefined) {
        // Keep a listener so a late error after destroy() cannot become an uncaught exception.
        socket.on('error', () => undefined);
        socket.destroy();
        reject(err);
      } else {
        resolve(value!);
      }
    };
    const onError = (err: Error) => finish(err);
    const onAbort = () =>
      finish(
        new EmailError('cancelled', 'The request was cancelled.', { protocol: options.protocol }),
      );
    const timer = setTimeout(
      () =>
        finish(
          new EmailError(
            'timeout',
            `The ${PROTOCOL_NAME[options.protocol]} server did not complete the connection in time.`,
            { retryable: true, protocol: options.protocol },
          ),
        ),
      options.timeoutMs,
    );
    options.signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('error', onError);
    socket.once('secureConnect', () => {
      try {
        const certificate = policy.verify(socket, options.protocol);
        finish(undefined, { socket, certificate });
      } catch (err) {
        finish(err);
      }
    });
  });
}

/**
 * An imapflow transport that performs the TLS handshake itself and calls imapflow's `onConnect`
 * (implicit TLS) or `onSecure` (after STARTTLS) only after the policy accepted the certificate.
 * imapflow writes nothing before `onConnect` and sends LOGIN/AUTHENTICATE only after `onSecure`
 * resolved its STARTTLS upgrade (`doSTARTTLS: true` makes a missing STARTTLS fatal), so a refused
 * certificate never sees a credential. A refusal destroys the socket with the `EmailError`, which
 * imapflow passes on as the rejection of `connect()`.
 */
export function createImapTransport(
  policy: TlsPolicy,
  onVerified: (certificate: ObservedCertificate) => void,
): ImapTransport {
  const secure = (socket: TLSSocket, done: () => void): TLSSocket => {
    socket.once('secureConnect', () => {
      let certificate: ObservedCertificate;
      try {
        certificate = policy.verify(socket, 'imap');
      } catch (err) {
        socket.destroy(err as Error);
        return;
      }
      onVerified(certificate);
      done();
    });
    return socket;
  };
  return {
    connect(options, onConnect): ImapTransportSocket {
      if (!options.secure) {
        return netConnect({ host: options.host, port: options.port }, onConnect);
      }
      return secure(
        tlsConnect({ ...policy.connectOptions(options.host), port: options.port }),
        onConnect,
      );
    },
    upgrade(socket, options, onSecure): ImapTransportSocket {
      return secure(
        tlsConnect({
          ...policy.connectOptions(options.host),
          port: options.port,
          socket: socket as unknown as Socket,
        }),
        onSecure,
      );
    },
  };
}

/** Last accepted leaf certificate per protocol. */
export class CertificateRecorder {
  readonly #certs = new Map<EmailProtocol, ObservedCertificate>();

  record(protocol: EmailProtocol, cert: ObservedCertificate): void {
    this.#certs.set(protocol, cert);
  }

  get(protocol: EmailProtocol): ObservedCertificate | undefined {
    return this.#certs.get(protocol);
  }
}
