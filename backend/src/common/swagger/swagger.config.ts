import { DocumentBuilder } from '@nestjs/swagger';

/**
 * Single source of truth for the OpenAPI document config, shared by
 * main.ts (live /api/docs UI) and generate-openapi.js (static spec export)
 * so the two never drift out of sync. Returns an unbuilt DocumentBuilder
 * so callers can append extra config (e.g. addServer) before calling .build().
 */
export function buildOpenApiConfig(): DocumentBuilder {
  return new DocumentBuilder()
    .setTitle('Agri-Fi API')
    .setDescription(
      'REST API for the Agri-Fi agricultural trade finance platform. ' +
        'Farmers list produce, traders create deals, investors fund them via Stellar escrow. ' +
        'Response contract: undefined optional object properties and missing optional relations are omitted, explicit null values are retained, and present collection properties are arrays (including empty arrays). JSON request bodies are limited to 1 MiB, webhook bodies to 256 KiB, and multipart files to 10 MiB by default; oversized payloads return HTTP 413 with statusCode, error=PAYLOAD_TOO_LARGE, message, path, and timestamp. Limits are configurable with HTTP_JSON_BODY_LIMIT_BYTES, HTTP_WEBHOOK_BODY_LIMIT_BYTES, and HTTP_MULTIPART_FILE_LIMIT_BYTES. ' +
        'See [Webhooks & API Keys Getting Started](docs/webhooks/getting-started.md) for partner integrations.',
    )
    .setVersion('1.0')
    .addBearerAuth(
      { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      'jwt',
    )
    .addTag('auth', 'Registration, login, KYC, and wallet linking')
    .addTag('admin', 'Administrative operations')
    .addTag('trade-deals', 'Create and browse agricultural trade deals')
    .addTag('investments', 'Fund trade deals and manage investments')
    .addTag('shipments', 'Record and query shipment milestones')
    .addTag('documents', 'Upload trade documents to IPFS')
    .addTag('users', 'User dashboard data')
    .addTag('stellar', 'Stellar network integration')
    .addTag('soroban', 'Soroban smart contract campaigns')
    .addTag('sep12', 'SEP-12 KYC info exchange')
    .addTag('sep24', 'SEP-24 interactive deposit and withdrawal')
    .addTag('health', 'System health status')
    .addTag('config', 'Runtime configuration');
}
