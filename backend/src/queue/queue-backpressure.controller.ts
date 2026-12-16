import {
  Body,
  Controller,
  Delete,
  Get,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { QueueBackpressureService } from './queue-backpressure.service';
import { SetQueueBackpressureOverrideDto } from './dto/set-queue-backpressure-override.dto';

@ApiTags('admin-queue')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('admin/queue')
export class QueueBackpressureController {
  constructor(private readonly backpressure: QueueBackpressureService) {}

  @Get('backpressure')
  @ApiOperation({ summary: 'Get queue backpressure state and recent audit entries' })
  getStatus() {
    return this.backpressure.getStatus();
  }

  @Post('backpressure/override')
  @ApiOperation({ summary: 'Set a time-limited queue prefetch override (audited)' })
  setOverride(
    @Body() dto: SetQueueBackpressureOverrideDto,
    @Req() req: Request & { user?: { id?: string; email?: string } },
  ) {
    const actor = req.user?.email || req.user?.id || 'admin';
    const override = this.backpressure.setOverride({
      prefetch: dto.prefetch,
      durationMs: dto.durationMs,
      reason: dto.reason,
      actor,
    });
    return { ok: true, override };
  }

  @Delete('backpressure/override')
  @ApiOperation({ summary: 'Clear active queue prefetch override (audited)' })
  clearOverride(@Req() req: Request & { user?: { id?: string; email?: string } }) {
    const actor = req.user?.email || req.user?.id || 'admin';
    this.backpressure.clearOverride(actor, 'manual clear');
    return { ok: true };
  }
}
