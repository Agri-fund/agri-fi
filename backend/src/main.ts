import 'dotenv-vault/config';

// Shim BigInt JSON serialization globally.
// Stellar ledger amounts (stroops, sequence numbers) can exceed Number.MAX_SAFE_INTEGER.
// Without this, JSON.stringify throws: "TypeError: Do not know how to serialize a BigInt".
// This ensures any BigInt that slips through the interceptor is still safely serialized as a string.
if (!(BigInt.prototype as any).toJSON) {
  (BigInt.prototype as any).toJSON = function () {
    return this.toString();
  };
}

import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { json, urlencoded } from 'express';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import {
  ValidationPipe,
  BadRequestException,
  VersioningType,
} from '@nestjs/common';
import { SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { injectApplicationSecrets } from './secrets/secrets.bootstrap';
import { startTracing, shutdownTracing } from './tracing/tracing';
import { buildOpenApiConfig } from './common/swagger/swagger.config';
import { applySecurityHeaders } from './common/middleware/security-headers.middleware';
import { Logger } from 'nestjs-pino';
import { JsonBigIntInterceptor } from './common/interceptors/json-bigint.interceptor';
import { UserContextInterceptor } from './common/interceptors/user-context.interceptor';
import { VersionInterceptor } from './common/interceptors/version.interceptor';
import { RateLimitGuard } from './common/guards/rate-limit.guard';
import { RateLimitHeadersInterceptor } from './common/interceptors/rate-limit-headers.interceptor';
import { ClsService } from 'nestjs-cls';
import * as cookieParser from 'cookie-parser';
import * as csrf from 'csurf';
import {
  bodyParserErrorHandler,
  captureRawBodyAndEnforceWebhookLimit,
  getHttpBodyLimits,
} from './common/http/body-limits';

async function bootstrap() {
  await injectApplicationSecrets();
  // Initialise OpenTelemetry tracing (#1233) before the Nest application (and
  // therefore any instrumented request handling) starts.
  startTracing();

  // The parser verify hook below preserves the raw request buffer on
  // req.rawBody, which is required by WebhookSignatureGuard for HMAC verification.
  //
  // bufferLogs: true — buffer bootstrap log lines until the Pino logger is
  // wired up, ensuring early startup messages are also structured JSON.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
    bodyParser: false,
    bufferLogs: true,
  });

  // Set query parser to 'extended' for Express v5 compatibility
  // This restores the nested object/array parsing behavior from Express v4
  app.set('query parser', 'extended');

  // Replace the default NestJS ConsoleLogger with the Pino-backed Logger so
  // every log line (including NestJS framework messages) is structured JSON.
  // This is the canonical way recommended by nestjs-pino.
  app.useLogger(app.get(Logger));

  app.getHttpAdapter().getInstance().disable('x-powered-by');
  app.getHttpAdapter().getInstance().set('etag', 'strong');
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", 'https:'],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          fontSrc: ["'self'", 'https:'],
          objectSrc: ["'none'"],
        },
      },
      frameguard: { action: 'deny' },
    }),
  );

  // DNS rebinding protection: reject requests whose Host header does not match
  // a known domain. /health is exempted so kubelet liveness/readiness probes
  // (which use the pod IP as Host) never get blocked.
  const allowedHosts = (process.env.ALLOWED_HOSTS ?? 'localhost')
    .split(',')
    .map((h) => h.trim().toLowerCase());

  app.use((req: any, res: any, next: () => void) => {
    if (req.path === '/health' || req.path === '/v1/health') {
      return next();
    }
    const host = (req.headers['host'] ?? '').split(':')[0].toLowerCase();
    if (!allowedHosts.includes(host)) {
      res.status(421).end('Misdirected Request');
      return;
    }
    next();
  });

  const bodyLimits = getHttpBodyLimits();
  app.use(
    json({
      limit: bodyLimits.jsonBytes,
      verify: captureRawBodyAndEnforceWebhookLimit(bodyLimits),
    }),
  );
  app.use(
    urlencoded({
      extended: true,
      limit: bodyLimits.jsonBytes,
      verify: captureRawBodyAndEnforceWebhookLimit(bodyLimits),
    }),
  );
  app.use(
    (
      error: unknown,
      request: Request,
      response: Response,
      next: NextFunction,
    ) => bodyParserErrorHandler(error, request, response, next),
  );

  app.use(applySecurityHeaders);

  // Cookie parser is required by csurf
  app.use(cookieParser());

  // CSRF protection for cookie-based (session) endpoints.
  // JWT-only routes are unaffected; the token is exposed via GET /csrf-token.
  const csrfProtection = csrf({
    cookie: { httpOnly: true, sameSite: 'strict' },
  });
  app.use((req: any, res: any, next: () => void) => {
    if (req.path === '/v1/edge/heartbeat' || req.path === '/v1/edge/sync') {
      return next();
    }
    csrfProtection(req, res, next);
  });

  // Expose CSRF token so clients can fetch it before mutating requests
  app.use('/csrf-token', (req: any, res: any) => {
    res.json({ csrfToken: req.csrfToken() });
  });

  // Global interceptor to convert BigInt values (Stellar ledger amounts, sequence numbers)
  // to strings in JSON responses, preventing precision loss and serialization errors.
  app.useGlobalInterceptors(
    new JsonBigIntInterceptor(),
    new UserContextInterceptor(app.get(ClsService)),
  );

  // Role-based adaptive rate limiting (#1133).
  // The guard runs after authentication guards (NestJS executes guards in
  // registration order, with global guards first, so the user/role context is
  // resolved from the request/JWT payload inside the guard itself).
  // The interceptor guarantees X-RateLimit-* headers are attached to every
  // response, including error responses produced by exception filters.
  app.useGlobalGuards(app.get(RateLimitGuard));
  app.useGlobalInterceptors(app.get(RateLimitHeadersInterceptor));

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      exceptionFactory: (errors) => {
        const walletError = errors.find(
          (e) =>
            e.property === 'walletAddress' &&
            e.constraints?.['isStellarPublicKey'],
        );
        if (walletError) {
          throw new BadRequestException({
            error: 'INVALID_WALLET_ADDRESS',
            code: 'INVALID_WALLET_ADDRESS',
            field: 'walletAddress',
            message: 'walletAddress must be a valid Stellar public key.',
          });
        }
        throw new BadRequestException(errors);
      },
    }),
  );

  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.useGlobalInterceptors(new VersionInterceptor());

  const allowedOrigins = (
    process.env.ALLOWED_ORIGINS ?? 'http://localhost:3000'
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error('Origin not allowed by CORS policy'));
      }
    },
    credentials: true,
  });

  // Use the fully-configured setupSwagger (includes production Basic-Auth guard)
  // instead of the previous inline setup that had no authentication.
  setupSwagger(app);

  app.enableShutdownHooks();

  // Flush pending spans before the process exits (#1233).
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      shutdownTracing()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    });
  }

  const port = process.env.PORT ?? 3001;
  await app.listen(port);
  console.log(`Agric-onchain backend running on port ${port}`);
}

/**
 * Configure Swagger UI with production Basic-Auth protection.
 *
 * Required env vars when NODE_ENV=production:
 *   SWAGGER_USER  — HTTP Basic Auth username (default: admin)
 *   SWAGGER_PASS  — HTTP Basic Auth password (no default; required in prod)
 */
function setupSwagger(app: any) {
  const isProd = process.env.NODE_ENV === 'production';

  if (isProd) {
    // Protect Swagger UI with HTTP Basic Auth in production
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const basicAuth = require('express-basic-auth');
    const user = process.env.SWAGGER_USER ?? 'admin';
    const pass = process.env.SWAGGER_PASS;
    if (!pass) {
      throw new Error(
        'SWAGGER_PASS must be set in production to protect the API docs.',
      );
    }
    app.use(
      '/api/docs',
      basicAuth({ users: { [user]: pass }, challenge: true }),
    );
  }

  const config = buildOpenApiConfig().build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, document, {
    swaggerOptions: { persistAuthorization: true },
  });
}

bootstrap();
