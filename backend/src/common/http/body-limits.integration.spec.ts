// These CommonJS packages export callable functions rather than ES defaults.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import express = require('express');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import multer = require('multer');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import request = require('supertest');
import {
  bodyParserErrorHandler,
  captureRawBodyAndEnforceWebhookLimit,
  getMultipartLimits,
} from './body-limits';

describe('request size limit integration', () => {
  it('accepts JSON at the boundary and returns the canonical 413 before the handler when exceeded', async () => {
    const app = express();
    let handlerCalls = 0;
    const limits = {
      jsonBytes: 8,
      webhookBytes: 7,
      multipartFileBytes: 4,
    };
    app.use(
      express.json({
        limit: limits.jsonBytes,
        verify: captureRawBodyAndEnforceWebhookLimit(limits),
      }),
    );
    app.use(bodyParserErrorHandler);
    app.post('/json', (_req, res) => {
      handlerCalls += 1;
      res.json({ accepted: true });
    });

    await request(app)
      .post('/json')
      .set('Content-Type', 'application/json')
      .send('{"a":1} ')
      .expect(200, { accepted: true });
    await request(app)
      .post('/json')
      .set('Content-Type', 'application/json')
      .send('{"a":1}  ')
      .expect(413)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          statusCode: 413,
          error: 'PAYLOAD_TOO_LARGE',
        });
      });

    expect(handlerCalls).toBe(1);
  });

  it('enforces the smaller webhook ceiling before the webhook handler', async () => {
    const app = express();
    let handlerCalls = 0;
    const limits = {
      jsonBytes: 8,
      webhookBytes: 7,
      multipartFileBytes: 4,
    };
    app.use(
      express.json({
        limit: limits.jsonBytes,
        verify: captureRawBodyAndEnforceWebhookLimit(limits),
      }),
    );
    app.use(bodyParserErrorHandler);
    app.post('/v1/auth/webhook', (_req, res) => {
      handlerCalls += 1;
      res.sendStatus(204);
    });

    await request(app)
      .post('/v1/auth/webhook')
      .set('Content-Type', 'application/json')
      .send('{"a":1}')
      .expect(204);
    await request(app)
      .post('/v1/auth/webhook')
      .set('Content-Type', 'application/json')
      .send('{"a":1} ')
      .expect(413);

    expect(handlerCalls).toBe(1);
  });

  it('rejects oversized multipart files without calling the upload handler', async () => {
    const app = express();
    let handlerCalls = 0;
    const upload = multer({
      storage: multer.memoryStorage(),
      limits: getMultipartLimits({
        HTTP_MULTIPART_FILE_LIMIT_BYTES: '4',
      } as NodeJS.ProcessEnv),
    }).single('file');
    app.post('/upload', (req, res, next) => {
      upload(req, res, (error) => {
        if (error) {
          bodyParserErrorHandler(error, req, res, next);
          return;
        }
        next();
      });
    });
    app.post('/upload', (_req, res) => {
      handlerCalls += 1;
      res.sendStatus(204);
    });

    await request(app)
      .post('/upload')
      .attach('file', Buffer.from('1234'), 'small.txt')
      .expect(204);
    await request(app)
      .post('/upload')
      .attach('file', Buffer.from('12345'), 'large.txt')
      .expect(413);

    expect(handlerCalls).toBe(1);
  });
});
