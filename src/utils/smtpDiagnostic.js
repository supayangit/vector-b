import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';

const SMTP_HOST = 'smtp.gmail.com';
const SMTP_PORT_465 = 465;
const SMTP_PORT_587 = 587;
const CONNECT_TIMEOUT_MS = 10_000;

const packageVersion = (packageName) => {
  try {
    const packageJsonPath = new URL(`../../node_modules/${packageName}/package.json`, import.meta.url);
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    return pkg.version || 'unknown';
  } catch {
    return 'unknown';
  }
};

const getEnvPresence = (key) => typeof process.env[key] === 'string' && process.env[key].trim() !== '';

const sanitizeErrorMessage = (errorLike) => {
  const raw = typeof errorLike === 'string'
    ? errorLike
    : errorLike && typeof errorLike.message === 'string'
      ? errorLike.message
      : 'Unknown error';

  return raw
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200) || 'Unknown error';
};

const resolveDns = async (hostname) => {
  const start = Date.now();

  try {
    const [ipv4, ipv6] = await Promise.all([
      dns.resolve4(hostname).catch(() => []),
      dns.resolve6(hostname).catch(() => []),
    ]);

    return {
      status: 'PASS',
      hostname,
      ipv4: Array.isArray(ipv4) ? ipv4 : [],
      ipv6: Array.isArray(ipv6) ? ipv6 : [],
      durationMs: Date.now() - start,
      resultOrder: typeof dns.getDefaultResultOrder === 'function' ? dns.getDefaultResultOrder() : 'unknown',
    };
  } catch (error) {
    return {
      status: 'FAIL',
      hostname,
      ipv4: [],
      ipv6: [],
      durationMs: Date.now() - start,
      errorCode: error?.code || 'UNKNOWN',
      errorMessage: sanitizeErrorMessage(error),
    };
  }
};

const testTcpConnection = (host, port, family, timeoutMs = CONNECT_TIMEOUT_MS) => new Promise((resolve) => {
  const startedAt = Date.now();
  let settled = false;
  const socket = net.createConnection({ host, port, family });

  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    resolve({
      ...result,
      host,
      port,
      family,
      durationMs: Date.now() - startedAt,
    });
  };

  const timer = setTimeout(() => {
    finish({
      status: 'FAIL',
      connected: false,
      errorCode: 'ETIMEDOUT',
      errorMessage: `Connection timeout after ${timeoutMs}ms`,
    });
  }, timeoutMs);

  socket.once('connect', () => {
    finish({ status: 'PASS', connected: true });
  });

  socket.once('timeout', () => {
    finish({
      status: 'FAIL',
      connected: false,
      errorCode: 'ETIMEDOUT',
      errorMessage: `Socket timeout after ${timeoutMs}ms`,
    });
  });

  socket.once('error', (error) => {
    finish({
      status: 'FAIL',
      connected: false,
      errorCode: error?.code || 'ECONNERROR',
      errorMessage: sanitizeErrorMessage(error),
    });
  });

  socket.once('close', () => {
    if (!settled) {
      finish({
        status: 'FAIL',
        connected: false,
        errorCode: 'CLOSED',
        errorMessage: 'Socket closed before successful connection',
      });
    }
  });
});

const testTlsConnection = (host, port, family, servername, timeoutMs = CONNECT_TIMEOUT_MS) => new Promise((resolve) => {
  const startedAt = Date.now();
  let settled = false;
  const socket = tls.connect({
    host,
    port,
    servername,
    family,
    rejectUnauthorized: true,
    timeout: timeoutMs,
  });

  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    resolve({
      ...result,
      host,
      port,
      family,
      durationMs: Date.now() - startedAt,
    });
  };

  const timer = setTimeout(() => {
    finish({
      status: 'FAIL',
      authorized: false,
      errorCode: 'ETIMEDOUT',
      errorMessage: `TLS handshake timeout after ${timeoutMs}ms`,
    });
  }, timeoutMs);

  socket.once('secureConnect', () => {
    finish({
      status: 'PASS',
      authorized: socket.authorized,
      protocol: socket.getProtocol?.() || 'unknown',
      authorizationError: socket.authorizationError ? String(socket.authorizationError) : null,
    });
  });

  socket.once('timeout', () => {
    finish({
      status: 'FAIL',
      authorized: false,
      errorCode: 'ETIMEDOUT',
      errorMessage: `TLS socket timeout after ${timeoutMs}ms`,
    });
  });

  socket.once('error', (error) => {
    finish({
      status: 'FAIL',
      authorized: false,
      errorCode: error?.code || 'TLS_ERROR',
      errorMessage: sanitizeErrorMessage(error),
    });
  });
});

const testSmtpGreeting = (host, port, family, servername, timeoutMs = CONNECT_TIMEOUT_MS) => new Promise((resolve) => {
  const startedAt = Date.now();
  let settled = false;
  let buffer = '';
  const socket = tls.connect({
    host,
    port,
    servername,
    family,
    rejectUnauthorized: true,
    timeout: timeoutMs,
  });

  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    resolve({
      ...result,
      host,
      port,
      family,
      durationMs: Date.now() - startedAt,
    });
  };

  const timer = setTimeout(() => {
    finish({
      status: 'FAIL',
      connectionSuccess: true,
      greetingReceived: false,
      responseCode: null,
      errorCode: 'ETIMEDOUT',
      errorMessage: `SMTP greeting timeout after ${timeoutMs}ms`,
    });
  }, timeoutMs);

  socket.once('secureConnect', () => {
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      const firstLine = (lines.find(Boolean) || '').trim();

      if (!firstLine) return;

      const match = /^220\b/.exec(firstLine);
      if (match) {
        finish({
          status: 'PASS',
          connectionSuccess: true,
          greetingReceived: true,
          responseCode: '220',
        });
        return;
      }

      finish({
        status: 'FAIL',
        connectionSuccess: true,
        greetingReceived: false,
        responseCode: firstLine.slice(0, 3) || null,
        errorMessage: 'SMTP greeting did not begin with 220',
      });
    });
  });

  socket.once('error', (error) => {
    finish({
      status: 'FAIL',
      connectionSuccess: false,
      greetingReceived: false,
      responseCode: null,
      errorCode: error?.code || 'TLS_ERROR',
      errorMessage: sanitizeErrorMessage(error),
    });
  });
});

const testSmtp587PlainCapability = (host, port, family, timeoutMs = CONNECT_TIMEOUT_MS) => new Promise((resolve) => {
  const startedAt = Date.now();
  let settled = false;
  let buffer = '';
  let greetingReceived = false;
  let ehloSent = false;
  const socket = net.createConnection({ host, port, family });

  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    resolve({
      ...result,
      host,
      port,
      family,
      durationMs: Date.now() - startedAt,
    });
  };

  const timer = setTimeout(() => {
    finish({
      status: 'FAIL',
      connected: false,
      greetingReceived: false,
      startTlsAvailable: false,
      errorCode: 'ETIMEDOUT',
      errorMessage: `SMTP 587 timeout after ${timeoutMs}ms`,
    });
  }, timeoutMs);

  socket.on('data', (chunk) => {
    if (settled) return;
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (!greetingReceived) {
        if (!/^220\b/.test(line)) {
          finish({
            status: 'FAIL',
            connected: true,
            greetingReceived: false,
            startTlsAvailable: false,
            responseCode: line.slice(0, 3) || null,
            errorMessage: 'SMTP 587 greeting did not begin with 220',
          });
          return;
        }

        greetingReceived = true;
        if (!ehloSent) {
          ehloSent = true;
          socket.write('EHLO smtp.gmail.com\r\n');
        }
        continue;
      }

      if (/^250\b/.test(line)) {
        if (/starttls/i.test(line)) {
          finish({
            status: 'PASS',
            connected: true,
            greetingReceived: true,
            startTlsAvailable: true,
            responseCode: '220',
          });
          return;
        }

        if (line.startsWith('250 ')) {
          finish({
            status: 'PASS',
            connected: true,
            greetingReceived: true,
            startTlsAvailable: false,
            responseCode: '220',
          });
          return;
        }
      }
    }
  });

  socket.once('timeout', () => {
    finish({
      status: 'FAIL',
      connected: false,
      greetingReceived: false,
      startTlsAvailable: false,
      errorCode: 'ETIMEDOUT',
      errorMessage: `SMTP 587 socket timeout after ${timeoutMs}ms`,
    });
  });

  socket.once('error', (error) => {
    finish({
      status: 'FAIL',
      connected: false,
      greetingReceived: false,
      startTlsAvailable: false,
      errorCode: error?.code || 'SMTP587_ERROR',
      errorMessage: sanitizeErrorMessage(error),
    });
  });
});

const testSmtp587StartTlsUpgrade = (host, port, family, timeoutMs = CONNECT_TIMEOUT_MS) => new Promise((resolve) => {
  const startedAt = Date.now();
  let settled = false;
  let buffer = '';
  let greetingReceived = false;
  let ehloSent = false;
  let sawStartTls = false;
  let startTlsCommandSent = false;
  const socket = net.createConnection({ host, port, family });

  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    resolve({
      ...result,
      host,
      port,
      family,
      durationMs: Date.now() - startedAt,
    });
  };

  const timer = setTimeout(() => {
    finish({
      status: 'FAIL',
      startTlsAvailable: false,
      authorized: false,
      errorCode: 'ETIMEDOUT',
      errorMessage: `STARTTLS upgrade timeout after ${timeoutMs}ms`,
    });
  }, timeoutMs);

  socket.on('data', (chunk) => {
    if (settled) return;
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (!greetingReceived) {
        if (!/^220\b/.test(line)) {
          finish({
            status: 'FAIL',
            startTlsAvailable: false,
            authorized: false,
            responseCode: line.slice(0, 3) || null,
            errorMessage: 'SMTP 587 greeting did not begin with 220',
          });
          return;
        }

        greetingReceived = true;
        if (!ehloSent) {
          ehloSent = true;
          socket.write('EHLO smtp.gmail.com\r\n');
        }
        continue;
      }

      if (startTlsCommandSent) {
        if (/^220\b/.test(line)) {
          const upgradeSocket = tls.connect({
            socket,
            servername: SMTP_HOST,
            rejectUnauthorized: true,
            family,
            timeout: timeoutMs,
          });

          upgradeSocket.once('secureConnect', () => {
            finish({
              status: 'PASS',
              startTlsAvailable: true,
              authorized: upgradeSocket.authorized,
              protocol: upgradeSocket.getProtocol?.() || 'unknown',
              authorizationError: upgradeSocket.authorizationError ? String(upgradeSocket.authorizationError) : null,
            });
          });

          upgradeSocket.once('error', (error) => {
            finish({
              status: 'FAIL',
              startTlsAvailable: true,
              authorized: false,
              errorCode: error?.code || 'STARTTLS_ERROR',
              errorMessage: sanitizeErrorMessage(error),
            });
          });

          upgradeSocket.once('timeout', () => {
            finish({
              status: 'FAIL',
              startTlsAvailable: true,
              authorized: false,
              errorCode: 'ETIMEDOUT',
              errorMessage: `STARTTLS upgrade timeout after ${timeoutMs}ms`,
            });
          });
          return;
        }
        continue;
      }

      if (/^250\b/.test(line)) {
        if (/starttls/i.test(line)) {
          sawStartTls = true;
        }

        if (line.startsWith('250 ') && !sawStartTls) {
          finish({
            status: 'FAIL',
            startTlsAvailable: false,
            authorized: false,
            responseCode: '250',
            errorMessage: 'STARTTLS capability not advertised by the SMTP server',
          });
          return;
        }

        if (line.startsWith('250 ') && sawStartTls && !startTlsCommandSent) {
          startTlsCommandSent = true;
          socket.write('STARTTLS\r\n');
          return;
        }
      }
    }
  });

  socket.once('error', (error) => {
    finish({
      status: 'FAIL',
      startTlsAvailable: false,
      authorized: false,
      errorCode: error?.code || 'SMTP587_ERROR',
      errorMessage: sanitizeErrorMessage(error),
    });
  });
});

const tryExistingNodemailerVerify = async () => {
  try {
    const mailerModule = await import('../config/mailer.js');
    const transporter = mailerModule?.transporter || mailerModule?.default?.transporter;

    if (!transporter) {
      return {
        status: 'SKIPPED',
        reason: 'No exported transporter exists in the current app mailer module; direct network checks are used instead.',
      };
    }

    if (typeof transporter.verify !== 'function') {
      return {
        status: 'SKIPPED',
        reason: 'The app transporter does not expose verify(), so the direct network checks remain the authoritative SMTP diagnostics.',
      };
    }

    const startedAt = Date.now();

    try {
      await transporter.verify();
      return {
        status: 'PASS',
        durationMs: Date.now() - startedAt,
        errorCode: null,
        command: 'VERIFY',
        responseCode: null,
        message: 'Transporter verify succeeded without sending an email.',
      };
    } catch (error) {
      return {
        status: 'FAIL',
        durationMs: Date.now() - startedAt,
        errorCode: error?.code || 'UNKNOWN',
        command: error?.command || 'VERIFY',
        responseCode: error?.responseCode || null,
        message: sanitizeErrorMessage(error),
      };
    }
  } catch {
    return {
      status: 'SKIPPED',
      reason: 'The current app mailer module cannot be imported directly for verification without changing the existing mailer configuration.',
    };
  }
};

export async function runSmtpDiagnostic() {
  const dnsResult = await resolveDns(SMTP_HOST);

  const pickFirst = (addresses) => {
    const list = Array.isArray(addresses) ? addresses : [];
    return list.length ? list[0] : null;
  };

  const ipv4Address = pickFirst(dnsResult.ipv4) || '8.8.8.8';
  const ipv6Address = pickFirst(dnsResult.ipv6) || '2001:4860:4860::8888';

  const tcp465Ipv4 = await testTcpConnection(ipv4Address, SMTP_PORT_465, 4, CONNECT_TIMEOUT_MS);
  const tcp465Ipv6 = await testTcpConnection(ipv6Address, SMTP_PORT_465, 6, CONNECT_TIMEOUT_MS);

  let tls465Ipv4 = { status: 'SKIPPED', reason: 'TCP IPv4 connection failed before TLS could be attempted.' };
  let tls465Ipv6 = { status: 'SKIPPED', reason: 'TCP IPv6 connection failed before TLS could be attempted.' };
  let smtpGreeting465Ipv4 = { status: 'SKIPPED', reason: 'TLS IPv4 did not complete successfully.' };
  let smtpGreeting465Ipv6 = { status: 'SKIPPED', reason: 'TLS IPv6 did not complete successfully.' };

  if (tcp465Ipv4.connected) {
    tls465Ipv4 = await testTlsConnection(ipv4Address, SMTP_PORT_465, 4, SMTP_HOST, CONNECT_TIMEOUT_MS);
    if (tls465Ipv4.status === 'PASS') {
      smtpGreeting465Ipv4 = await testSmtpGreeting(ipv4Address, SMTP_PORT_465, 4, SMTP_HOST, CONNECT_TIMEOUT_MS);
    }
  }

  if (tcp465Ipv6.connected) {
    tls465Ipv6 = await testTlsConnection(ipv6Address, SMTP_PORT_465, 6, SMTP_HOST, CONNECT_TIMEOUT_MS);
    if (tls465Ipv6.status === 'PASS') {
      smtpGreeting465Ipv6 = await testSmtpGreeting(ipv6Address, SMTP_PORT_465, 6, SMTP_HOST, CONNECT_TIMEOUT_MS);
    }
  }

  const smtp587Ipv4 = await testSmtp587PlainCapability(ipv4Address, SMTP_PORT_587, 4, CONNECT_TIMEOUT_MS);
  const smtp587Ipv6 = await testSmtp587PlainCapability(ipv6Address, SMTP_PORT_587, 6, CONNECT_TIMEOUT_MS);

  const startTls587Ipv4 = smtp587Ipv4.connected && smtp587Ipv4.startTlsAvailable
    ? await testSmtp587StartTlsUpgrade(ipv4Address, SMTP_PORT_587, 4, CONNECT_TIMEOUT_MS)
    : { status: 'SKIPPED', reason: 'STARTTLS not offered on IPv4 port 587; no secure upgrade was attempted.' };

  const startTls587Ipv6 = smtp587Ipv6.connected && smtp587Ipv6.startTlsAvailable
    ? await testSmtp587StartTlsUpgrade(ipv6Address, SMTP_PORT_587, 6, CONNECT_TIMEOUT_MS)
    : { status: 'SKIPPED', reason: 'STARTTLS not offered on IPv6 port 587; no secure upgrade was attempted.' };

  const nodemailerVerifyResult = await tryExistingNodemailerVerify();

  return {
    dns: dnsResult,
    smtp465: {
      tcpIpv4: tcp465Ipv4,
      tcpIpv6: tcp465Ipv6,
      tlsIpv4: tls465Ipv4,
      tlsIpv6: tls465Ipv6,
      smtpGreetingIpv4: smtpGreeting465Ipv4,
      smtpGreetingIpv6: smtpGreeting465Ipv6,
    },
    smtp587: {
      dns: { ipv4: dnsResult.ipv4, ipv6: dnsResult.ipv6 },
      tcpIpv4: smtp587Ipv4,
      tcpIpv6: smtp587Ipv6,
      startTlsIpv4: startTls587Ipv4,
      startTlsIpv6: startTls587Ipv6,
    },
    nodemailerVerify: nodemailerVerifyResult,
    runtime: {
      nodeEnv: process.env.NODE_ENV || 'development',
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      nodemailerVersion: packageVersion('nodemailer'),
      betterAuthVersion: packageVersion('better-auth'),
      dnsResultOrder: typeof dns.getDefaultResultOrder === 'function' ? dns.getDefaultResultOrder() : 'unknown',
      emailUserPresent: getEnvPresence('EMAIL_USER'),
      emailPassPresent: getEnvPresence('EMAIL_PASS'),
    },
  };
}

export { SMTP_HOST, SMTP_PORT_465, SMTP_PORT_587, CONNECT_TIMEOUT_MS };
