import { ApiProperty } from '@nestjs/swagger';
import {
  IsEmail,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { IsStrongPassword } from '../validators/password-strength.validator';

export class RequestPasswordResetDto {
  @ApiProperty({ example: 'farmer@example.com' })
  @IsEmail()
  email: string;
}

export class CompletePasswordResetDto {
  @ApiProperty()
  @IsString()
  @MinLength(32)
  @MaxLength(128)
  token: string;

  @ApiProperty({ description: 'New password (minimum 12 characters)' })
  @IsString()
  @MinLength(12)
  @MaxLength(128)
  @IsStrongPassword()
  newPassword: string;
}
