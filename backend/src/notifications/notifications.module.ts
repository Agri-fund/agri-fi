import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { NotificationsGateway } from './notifications.gateway';
import { NotificationsService } from './notifications.service';
import { EmailTemplateService } from './email-template.service';
import { NotificationsController } from './notifications.controller';
import { NotificationPreferencesController } from './notification-preferences.controller';
import { NotificationPreferencesService } from './notification-preferences.service';
import { NotificationEntity } from './entities/notification.entity';
import { NotificationDeliveryAudit } from './entities/notification-delivery-audit.entity';
import { NotificationPreference } from './entities/notification-preference.entity';
import { PushSubscriptionEntity } from './entities/push-subscription.entity';
import { NotificationDeduplicationService } from './notification-deduplication.service';
import { PushNotificationService } from './push-notification.service';
import { WsJwtGuard } from './ws-jwt.guard';
import { OptionalWsJwtGuard } from './optional-ws-jwt.guard';
import { SmsRateLimiterService } from './sms-rate-limiter.service';
import { SMS_PROVIDER_TOKEN } from './providers/sms.provider';
import { AfricasTalkingProvider } from './providers/africas-talking.provider';
import { TwilioProvider } from './providers/twilio.provider';
import { FakeSmsProvider } from './providers/fake-sms.provider';
import { SmsNotificationHelper } from './sms-notification-helper';
import { WatchlistNotificationService } from './watchlist-notification.service';

@Module({
  imports: [
    ConfigModule,
    AuthModule,
    TypeOrmModule.forFeature([
      NotificationEntity,
      NotificationDeliveryAudit,
      NotificationPreference,
      PushSubscriptionEntity,
    ]),
  ],
  controllers: [NotificationsController, NotificationPreferencesController],
  providers: [
    NotificationsService,
    NotificationDeduplicationService,
    EmailTemplateService,
    NotificationsGateway,
    NotificationPreferencesService,
    PushNotificationService,
    SmsRateLimiterService,
    SmsNotificationHelper,
    WatchlistNotificationService,
    WsJwtGuard,
    OptionalWsJwtGuard,
    {
      provide: SMS_PROVIDER_TOKEN,
      useFactory: (configService: ConfigService) => {
        const provider = configService.get<string>(
          'NOTIFICATIONS_SMS_PROVIDER',
          'fake',
        );

        if (provider === 'africas_talking') {
          return new AfricasTalkingProvider(configService);
        } else if (provider === 'twilio') {
          return new TwilioProvider(configService);
        }
        // Default to fake provider for testing
        return new FakeSmsProvider();
      },
      inject: [ConfigService],
    },
  ],
  exports: [
    NotificationsService,
    NotificationDeduplicationService,
    NotificationsGateway,
    EmailTemplateService,
    NotificationPreferencesService,
    PushNotificationService,
    SmsRateLimiterService,
    SmsNotificationHelper,
    WatchlistNotificationService,
  ],
})
export class NotificationsModule {}
