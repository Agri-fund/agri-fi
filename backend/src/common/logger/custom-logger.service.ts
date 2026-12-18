import { ConsoleLogger, Injectable, LogLevel } from '@nestjs/common';
import { redactString, redactValue } from '../logging/log-redaction';

@Injectable()
export class CustomLogger extends ConsoleLogger {
  private readonly isProd = process.env.NODE_ENV === 'production';

  protected formatMessage(
    logLevel: LogLevel,
    message: unknown,
    pidMessage: string,
    formattedLogLevel: string,
    contextMessage: string,
    timestampDiff: string,
  ): string {
    const sanitizedMessage =
      typeof message === 'string'
        ? redactString(message)
        : redactValue(message);

    if (this.isProd) {
      return (
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: logLevel,
          context: this.context ?? contextMessage.replace(/[[\]]/g, '').trim(),
          message: sanitizedMessage,
        }) + '\n'
      );
    }
    return super.formatMessage(
      logLevel,
      sanitizedMessage,
      pidMessage,
      formattedLogLevel,
      contextMessage,
      timestampDiff,
    );
  }
}
