import { describe, expect, it } from 'vitest';
import {
  classifyImapError,
  classifySmtpError,
  scrubError,
  scrubSecrets,
  serverText,
} from './classify.ts';
import { EmailError } from './errors.ts';

const secrets = { username: 'user@example.test', password: 's3cret-Pa55word!' };
const b64 = (s: string) => Buffer.from(s).toString('base64');

const imapNo = (code: string | undefined, text: string, status = 'NO') =>
  Object.assign(new Error('Command failed'), {
    responseStatus: status,
    responseText: text,
    ...(code ? { serverResponseCode: code } : {}),
    executedCommand: 'A1 SELECT "x"',
  });

const smtpErr = (code: string, command: string, response: string, extra: object = {}) =>
  Object.assign(new Error(`Something: ${response}`), {
    code,
    command,
    response,
    responseCode: Number(/^\d{3}/.exec(response)?.[0]),
    ...extra,
  });

describe('server text and secrets', () => {
  it('keeps the first line only, strips control and bidi characters and caps the length', () => {
    expect(serverText('first\r\nsecond')).toBe('first');
    expect(serverText('a\u0007b\u202ec\u200bd')).toBe('abcd');
    expect(serverText('x'.repeat(400))).toHaveLength(300);
    expect(serverText(undefined)).toBe('');
  });

  it('removes a password that the server split with invisible characters', () => {
    const secrets = { username: 'user@example.test', password: 'p4ss-w0rd-secret' };
    const echoed = `Invalid login for p4ss-\u200bw0rd-\u2060secret`;
    expect(serverText(echoed, secrets)).not.toContain('p4ss-w0rd-secret');
    expect(serverText(echoed, secrets)).toContain('***');
  });

  it('removes the password in plain and encoded forms', () => {
    const forms = [
      secrets.password,
      b64(secrets.password),
      b64(`\0${secrets.username}\0${secrets.password}`),
      b64(`${secrets.username}\0${secrets.username}\0${secrets.password}`),
    ];
    for (const form of forms) {
      expect(scrubSecrets(`echo ${form} end`, secrets)).toBe('echo *** end');
    }
  });

  it('scrubs messages and details of EmailErrors', () => {
    const err = scrubError(
      new EmailError('upstream_error', `bad ${secrets.password}`, {
        details: { x: b64(secrets.password) },
      }),
      secrets,
    );
    expect(JSON.stringify([err.message, err.details])).not.toContain(secrets.password);
    expect(JSON.stringify(err.details)).not.toContain(b64(secrets.password));
  });
});

describe('classifyImapError', () => {
  it.each([
    ['ECONNREFUSED', 'unavailable', /Could not reach the IMAP server \(ECONNREFUSED\)/],
    ['ENOTFOUND', 'unavailable', /ENOTFOUND/],
    ['EHOSTUNREACH', 'unavailable', /EHOSTUNREACH/],
    ['ECONNRESET', 'unavailable', /ECONNRESET/],
    ['CONNECT_TIMEOUT', 'timeout', /did not answer in time/],
    ['GREETING_TIMEOUT', 'timeout', /did not answer in time/],
    ['ETIMEOUT', 'timeout', /did not answer in time/],
    ['NoConnection', 'unavailable', /closed/],
    ['ERR_SSL_WRONG_VERSION_NUMBER', 'tls_error', /TLS handshake/],
    ['LiteralTooLarge', 'too_large', /size limits/],
  ])('%s → %s', (code, expected, message) => {
    const err = classifyImapError(Object.assign(new Error('raw library text'), { code }));
    expect(err.code).toBe(expected);
    expect(err.protocol).toBe('imap');
    expect(err.message).toMatch(message);
    expect(err.message).not.toContain('raw library text');
    expect(err.retryable).toBe(expected === 'unavailable' || expected === 'timeout');
  });

  it('maps authentication failures', () => {
    for (const e of [
      Object.assign(new Error('x'), { authenticationFailed: true, responseText: secrets.password }),
      Object.assign(new Error('x'), { name: 'AuthenticationFailure' }),
      imapNo('AUTHENTICATIONFAILED', 'Invalid credentials'),
    ]) {
      const err = classifyImapError(e, { secrets });
      expect(err.code).toBe('unauthenticated');
      expect(err.message).toBe(
        'The IMAP server rejected the username or password. An administrator has to check the instance credentials.',
      );
      expect(err.message).not.toContain(secrets.password);
    }
  });

  it('maps a refused STARTTLS as a TLS failure', () => {
    const err = classifyImapError(
      Object.assign(new Error('Server does not support STARTTLS'), { tlsFailed: true }),
    );
    expect(err.code).toBe('tls_error');
    expect(err.message).toMatch(/STARTTLS/);
  });

  it.each([
    ['NONEXISTENT', 'not_found', false],
    ['TRYCREATE', 'not_found', false],
    ['ALREADYEXISTS', 'conflict', false],
    ['NOPERM', 'permission_denied', false],
    ['OVERQUOTA', 'quota_exceeded', false],
    ['UNAVAILABLE', 'unavailable', true],
    ['INUSE', 'unavailable', true],
    ['SERVERBUG', 'unavailable', true],
    ['CANNOT', 'failed_precondition', false],
    ['LIMIT', 'failed_precondition', false],
    ['CLIENTBUG', 'upstream_error', false],
  ])('NO [%s] → %s', (code, expected, retryable) => {
    const err = classifyImapError(imapNo(code, 'Server says\r\nmore'));
    expect(err.code).toBe(expected);
    expect(err.retryable).toBe(retryable);
    expect(err.message).toContain('Server says');
    expect(err.message).not.toContain('more');
    expect(err.details).toMatchObject({ response_code: code });
  });

  it('falls back to the response text without a code', () => {
    expect(classifyImapError(imapNo(undefined, 'No such mailbox')).code).toBe('not_found');
    expect(classifyImapError(imapNo(undefined, 'Mailbox already exists')).code).toBe('conflict');
    expect(classifyImapError(imapNo(undefined, 'Mailbox is read-only')).code).toBe(
      'permission_denied',
    );
    expect(classifyImapError(imapNo(undefined, 'Weird', 'BAD')).code).toBe('upstream_error');
    expect(classifyImapError(imapNo(undefined, '[OVERQUOTA] full')).code).toBe('quota_exceeded');
  });

  it('maps BYE and imapflow NotFound', () => {
    const bye = classifyImapError(
      Object.assign(new Error('x'), { responseStatus: 'BYE', reason: 'Shutting down\nnow' }),
    );
    expect(bye).toMatchObject({ code: 'unavailable', retryable: true });
    expect(bye.message).toContain('Shutting down');
    expect(
      classifyImapError(Object.assign(new Error('x'), { code: 'NotFound' }), { folder: 'Nope' })
        .message,
    ).toContain('Nope');
  });

  it('never forwards unknown library messages and passes EmailErrors through scrubbed', () => {
    const err = classifyImapError(new Error(`weird ${secrets.password}`), { secrets });
    expect(err.code).toBe('upstream_error');
    expect(err.message).not.toContain('weird');
    const passed = classifyImapError(new EmailError('not_found', `x ${secrets.password}`), {
      secrets,
    });
    expect(passed.code).toBe('not_found');
    expect(passed.message).not.toContain(secrets.password);
  });

  it('removes echoed credentials from server text', () => {
    const err = classifyImapError(
      imapNo(undefined, `Bad command A1 LOGIN user ${secrets.password}`, 'BAD'),
      { secrets },
    );
    expect(err.message).not.toContain(secrets.password);
    expect(err.message).toContain('***');
  });
});

describe('classifySmtpError', () => {
  it('maps network failures with the node code', () => {
    const err = classifySmtpError(
      Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ESOCKET',
        originalCode: 'ECONNREFUSED',
        command: 'CONN',
      }),
    );
    expect(err).toMatchObject({ code: 'unavailable', retryable: true, protocol: 'smtp' });
    expect(err.message).toBe('Could not reach the SMTP server (ECONNREFUSED).');
  });

  it('maps timeouts', () => {
    const err = classifySmtpError(
      Object.assign(new Error('Greeting never received'), {
        code: 'ETIMEDOUT',
        timeoutType: 'GREETING_TIMEOUT',
      }),
    );
    expect(err).toMatchObject({ code: 'timeout', retryable: true });
  });

  it.each([535, 534, 530])('maps %i at AUTH to unauthenticated', (code) => {
    const err = classifySmtpError(
      smtpErr(
        'EAUTH',
        'AUTH PLAIN',
        `${code} 5.7.8 Authentication failed ${b64(`\0${secrets.username}\0${secrets.password}`)}`,
      ),
      { secrets },
    );
    expect(err.code).toBe('unauthenticated');
    expect(err.status).toBe(code);
    expect(err.message).toBe(
      'The SMTP server rejected the username or password. An administrator has to check the instance credentials.',
    );
  });

  it('maps a refused STARTTLS', () => {
    const err = classifySmtpError(smtpErr('ETLS', 'STARTTLS', '502 5.5.1 Unrecognized command'));
    expect(err.code).toBe('tls_error');
  });

  it.each([
    ['421 4.3.0 Try later', 'MAIL FROM', 'unavailable', true],
    ['451 4.3.0 Local error', 'DATA', 'unavailable', true],
    ['452 4.2.2 Mailbox full', 'RCPT TO', 'unavailable', true],
    ['550 5.1.1 No such user', 'RCPT TO', 'recipient_rejected', false],
    ['553 5.1.3 Bad address', 'RCPT TO', 'recipient_rejected', false],
    ['551 User not local', 'RCPT TO', 'recipient_rejected', false],
    ['552 5.3.4 Message size exceeds limit', 'DATA', 'too_large', false],
    ['552 Message too big', 'MAIL FROM', 'too_large', false],
    ['552 5.2.2 Mailbox full', 'RCPT TO', 'quota_exceeded', false],
    ['554 5.7.1 Rejected by policy', 'DATA', 'permission_denied', false],
    ['550 5.7.1 Spam', 'DATA', 'permission_denied', false],
    ['500 5.5.2 Syntax error', 'MAIL FROM', 'upstream_error', false],
  ])('%s at %s → %s', (response, command, expected, retryable) => {
    const err = classifySmtpError(
      smtpErr('EENVELOPE', command, response, { rejected: ['bob@example.com'] }),
    );
    expect(err.code).toBe(expected);
    expect(err.retryable).toBe(retryable);
    expect(err.status).toBe(Number(response.slice(0, 3)));
    if (expected === 'recipient_rejected')
      expect(err.details?.rejected).toEqual(['bob@example.com']);
  });

  it('maps nodemailer’s own SIZE refusal', () => {
    const err = classifySmtpError(
      Object.assign(new Error('Message size larger than allowed 100'), {
        code: 'EMESSAGE',
        command: 'MAIL FROM',
      }),
    );
    expect(err.code).toBe('too_large');
  });

  it('reports a lost connection after the data as delivery_uncertain', () => {
    for (const e of [
      Object.assign(new Error('Connection closed unexpectedly'), {
        code: 'ECONNECTION',
        command: 'CONN',
      }),
      Object.assign(new Error('Timeout'), { code: 'ETIMEDOUT' }),
    ]) {
      const err = classifySmtpError(e, { dataSent: true });
      expect(err).toMatchObject({ code: 'delivery_uncertain', retryable: false });
      expect(err.message).toMatch(/Sent folder/);
    }
    // a definite answer after the data is not uncertain
    expect(
      classifySmtpError(smtpErr('EMESSAGE', 'DATA', '554 5.7.1 Spam'), { dataSent: true }).code,
    ).toBe('permission_denied');
  });

  it('never forwards raw messages', () => {
    const err = classifySmtpError(new Error(`odd ${secrets.password}`), { secrets });
    expect(err.code).toBe('upstream_error');
    expect(err.message).not.toContain('odd');
  });
});
