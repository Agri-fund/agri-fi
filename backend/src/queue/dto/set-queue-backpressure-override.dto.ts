import { ApiProperty } from '@nestjs/swagger';
import { IsInt, IsString, MaxLength, Min } from 'class-validator';

export class SetQueueBackpressureOverrideDto {
  @ApiProperty({ example: 2, description: 'Prefetch/concurrency to force while override is active' })
  @IsInt()
  @Min(1)
  prefetch!: number;

  @ApiProperty({ example: 300000, description: 'Override duration in milliseconds' })
  @IsInt()
  @Min(1000)
  durationMs!: number;

  @ApiProperty({ example: 'Incident #123: protect downstream provider', description: 'Audit reason for override' })
  @IsString()
  @MaxLength(500)
  reason!: string;
}
