import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Req,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  ApiKeyService,
  GeneratedApiKeyResponse,
  MaskedApiKey,
} from './api-key.service';
import { API_KEY_SCOPES, ApiKeyScope } from './entities/api-key.entity';

export class CreateApiKeyDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  label: string;

  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(API_KEY_SCOPES.length)
  @IsIn(API_KEY_SCOPES, { each: true })
  scopes: ApiKeyScope[];

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(128, { each: true })
  resourceIds: string[] = [];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  expiresInDays?: number;
}

@ApiTags('API Keys')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('api-keys')
export class ApiKeyController {
  constructor(private readonly apiKeyService: ApiKeyService) {}

  @Post()
  @ApiOperation({
    summary: 'Create new API key for M2M communication (raw key returned once)',
  })
  async createKey(
    @Req() req: { user: { id: string } },
    @Body() dto: CreateApiKeyDto,
  ): Promise<GeneratedApiKeyResponse> {
    return await this.apiKeyService.createApiKey(
      req.user.id,
      dto.label,
      dto.scopes,
      dto.resourceIds ?? [],
      dto.expiresInDays,
    );
  }

  @Get()
  @ApiOperation({ summary: 'List API keys owned by user with masked values' })
  async listKeys(@Req() req: { user: { id: string } }): Promise<MaskedApiKey[]> {
    return await this.apiKeyService.listKeys(req.user.id);
  }

  @Post(':id/rotate')
  @ApiOperation({
    summary: 'Rotate an API key and revoke its previous value atomically',
  })
  async rotateKey(
    @Req() req: { user: { id: string } },
    @Param('id') id: string,
  ): Promise<GeneratedApiKeyResponse> {
    return this.apiKeyService.rotateKey(req.user.id, id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke an active API key' })
  async revokeKey(
    @Req() req: { user: { id: string } },
    @Param('id') id: string,
  ): Promise<void> {
    await this.apiKeyService.revokeKey(req.user.id, id);
  }
}
