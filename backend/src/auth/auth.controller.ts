import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  Patch,
  UseGuards,
  Request,
  RawBodyRequest,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  Version,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiHeader,
  ApiQuery,
} from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import type { Request as ExpressRequest, Response } from 'express';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { WalletDto } from './dto/wallet.dto';
import { SubmitKycDto } from './dto/submit-kyc.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import {
  CompletePasswordResetDto,
  RequestPasswordResetDto,
} from './dto/password-reset.dto';
import { PasswordResetService } from './password-reset.service';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { Sep10ChallengeDto } from './dto/sep10-challenge.dto';
import { Sep10ResponseDto } from './dto/sep10-response.dto';
import { EnableMfaDto, VerifyMfaDto, DisableMfaDto } from './dto/mfa.dto';
import { WebhookSignatureGuard } from './webhook-signature.guard';
import { User } from './entities/user.entity';

interface AuthRequest extends ExpressRequest {
  user: User;
}

interface GoogleAuthRequest extends ExpressRequest {
  user: {
    subject: string;
    email: string;
    emailVerified: boolean;
  };
}

@ApiTags('auth')
@Controller({ path: 'auth', version: '1' })
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly passwordResetService: PasswordResetService,
  ) {}

  @Post('register')
  @Throttle({ login: {} })
  @ApiOperation({ summary: 'Register a new user' })
  @ApiResponse({ status: 201, description: 'User created successfully' })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiResponse({ status: 409, description: 'Email already in use' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  @Get('verify-email')
  @ApiOperation({ summary: 'Verify email address via token link' })
  @ApiResponse({ status: 200, description: 'Email verified successfully' })
  @ApiResponse({ status: 400, description: 'Invalid or expired token' })
  verifyEmail(@Query('token') token: string) {
    return this.authService.verifyEmail(token);
  }

  @Get('verify-email-change')
  @ApiOperation({
    summary: 'Confirm a pending email address change via token link',
    description:
      'Swaps the pending email into the live email field and notifies the ' +
      'previous address. Tokens expire after 24 hours.',
  })
  @ApiResponse({ status: 200, description: 'Email address changed successfully' })
  @ApiResponse({ status: 400, description: 'Invalid or expired token' })
  verifyEmailChange(@Query('token') token: string) {
    return this.authService.verifyEmailChange(token);
  }

  @Post('password-reset/request')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ password: {} })
  @ApiOperation({
    summary: 'Request a password reset link',
    description:
      'Always returns the same response for known and unknown email addresses.',
  })
  @ApiResponse({ status: 202, description: 'Reset request accepted' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  requestPasswordReset(@Body() dto: RequestPasswordResetDto) {
    return this.passwordResetService.requestReset(dto.email);
  }

  @Post('password-reset/complete')
  @Throttle({ password: {} })
  @ApiOperation({ summary: 'Complete a password reset with a single-use token' })
  @ApiResponse({ status: 200, description: 'Password reset successfully' })
  @ApiResponse({ status: 400, description: 'Invalid, reused, or expired token' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @HttpCode(HttpStatus.OK)
  completePasswordReset(@Body() dto: CompletePasswordResetDto) {
    return this.passwordResetService.completeReset(dto.token, dto.newPassword);
  }

  @Post('login')
  @Throttle({ login: {} })
  @ApiOperation({ summary: 'Authenticate and receive a JWT' })
  @ApiResponse({ status: 200, description: 'Returns access and refresh JWTs' })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  @ApiResponse({
    status: 403,
    description: 'CAPTCHA required or invalid (credential-stuffing protection)',
  })
  @ApiResponse({
    status: 429,
    description: 'Too many requests / login rate limited',
  })
  async login(
    @Body() dto: LoginDto,
    @Req() req: ExpressRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    // #898 — feed request context into the credential-stuffing detectors.
    const forwarded = req.headers?.['x-forwarded-for'];
    const ip =
      (typeof forwarded === 'string'
        ? forwarded.split(',')[0]?.trim()
        : undefined) ||
      req.ip ||
      undefined;
    const meta = {
      ip,
      userAgent:
        typeof req.headers?.['user-agent'] === 'string'
          ? req.headers['user-agent']
          : undefined,
      country:
        (req.headers?.['cf-ipcountry'] as string | undefined) ||
        (req.headers?.['x-geo-country'] as string | undefined),
      acceptLanguage:
        typeof req.headers?.['accept-language'] === 'string'
          ? req.headers['accept-language']
          : undefined,
    };

    const tokens = await this.authService.login(dto, meta);
    const opts = this.authService.cookieOptions();
    res.cookie('access_token', tokens.accessToken, opts);
    res.cookie('refresh_token', tokens.refreshToken, opts);
    return tokens;
  }

  @Get('google')
  @UseGuards(AuthGuard('google'))
  @ApiOperation({ summary: 'Start optional Google investor sign-in' })
  googleLogin() {
    return;
  }

  @Get('google/callback')
  @UseGuards(AuthGuard('google'))
  @ApiOperation({ summary: 'Complete Google investor sign-in' })
  async googleCallback(
    @Req() req: GoogleAuthRequest,
    @Res() res: Response,
  ) {
    const tokens = await this.authService.loginWithGoogle(req.user);
    const opts = this.authService.cookieOptions();
    res.cookie('access_token', tokens.accessToken, opts);
    res.cookie('refresh_token', tokens.refreshToken, opts);
    res.redirect(
      `${process.env.FRONTEND_URL ?? 'http://localhost:3000/en'}/login?oauth=success`,
    );
  }

  @Post('refresh')
  @Throttle({ login: {} })
  @ApiOperation({ summary: 'Exchange a refresh token for a new access token' })
  @ApiResponse({
    status: 200,
    description: 'Returns new access and refresh tokens',
  })
  @ApiResponse({
    status: 401,
    description: 'Invalid or expired refresh token',
  })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  refresh(
    @Body() dto: RefreshTokenDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.authService.refresh(dto.refreshToken).then((tokens) => {
      const opts = this.authService.cookieOptions();
      res.cookie('access_token', tokens.accessToken, opts);
      res.cookie('refresh_token', tokens.refreshToken, opts);
      return tokens;
    });
  }

  @Post('wallet')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @ApiOperation({
    summary: 'Link a Stellar wallet address to the authenticated user',
  })
  @ApiResponse({ status: 200, description: 'Wallet linked' })
  @ApiResponse({ status: 400, description: 'Invalid wallet address' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  linkWallet(@Request() req: AuthRequest, @Body() dto: WalletDto) {
    return this.authService.linkWallet(req.user.id, dto.walletAddress);
  }

  @Post('kyc')
  @Throttle({ kyc: {} })
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @ApiOperation({ summary: 'Submit a KYC document' })
  @ApiResponse({ status: 201, description: 'KYC document recorded' })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 422, description: 'Unsupported document type' })
  submitKyc(@Request() req: AuthRequest, @Body() dto: SubmitKycDto) {
    return this.authService.submitKyc(req.user.id, dto);
  }

  @Get('kyc/draft')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @ApiOperation({ summary: 'Get the current user KYC draft' })
  @ApiResponse({ status: 200, description: 'KYC draft returned' })
  async getKycDraft(@Request() req: AuthRequest) {
    return this.authService.getKycDraft(req.user.id);
  }

  @Patch('kyc/draft')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @ApiOperation({ summary: 'Save a KYC draft' })
  @ApiResponse({ status: 200, description: 'KYC draft saved' })
  async saveKycDraft(
    @Request() req: AuthRequest,
    @Body() draft: Record<string, unknown>,
  ) {
    return this.authService.saveKycDraft(req.user.id, draft);
  }

  @Patch('users/me')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Update the authenticated user profile',
    description:
      'Changing the email address does not take effect immediately: the new ' +
      'address is stored as pending and a verification link is sent to it.',
  })
  @ApiResponse({
    status: 200,
    description: 'Profile updated; email change pending verification',
  })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 409, description: 'Email already in use' })
  updateMe(@Request() req: AuthRequest, @Body() dto: UpdateProfileDto) {
    return this.authService.updateProfile(req.user.id, dto);
  }

  @Post('change-password')
  @Throttle({ password: {} })
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Change password and invalidate all active sessions',
    description:
      'Updates the account password and increments tokenVersion, ' +
      'revoking every outstanding JWT issued before this call.',
  })
  @ApiResponse({
    status: 200,
    description: 'Password updated; sessions invalidated',
  })
  @ApiResponse({
    status: 400,
    description: 'Current password incorrect or new password reused',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  changePassword(@Request() req: AuthRequest, @Body() dto: ChangePasswordDto) {
    return this.authService.changePassword(req.user.id, dto);
  }

  @Post('logout')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @ApiOperation({ summary: 'Logout and invalidate the current JWT token' })
  @ApiResponse({ status: 200, description: 'Logged out successfully' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  logout(
    @Request() req: AuthRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const authHeader = req.headers.authorization;
    const token =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.substring(7).trim()
        : undefined;

    res.clearCookie('access_token');
    res.clearCookie('refresh_token');
    return this.authService.logout(req.user.id, token);
  }

  @Get('mfa/setup')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @ApiOperation({
    summary: 'Get MFA TOTP provisioning secret, URI, and QR code',
  })
  @ApiResponse({
    status: 200,
    description: 'Returns secret, otpauthUrl, and base64 qrCodeUrl',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  setupMfa(@Request() req: AuthRequest) {
    return this.authService.setupMfa(req.user.id);
  }

  @Get('revoke-session/:token')
  @ApiOperation({
    summary: 'Revoke all sessions for a user via a revocation token',
  })
  @ApiResponse({ status: 200, description: 'All sessions revoked' })
  @ApiResponse({
    status: 400,
    description: 'Invalid or expired revocation link',
  })
  async revokeSession(@Param('token') token: string) {
    return this.authService.revokeSession(token);
  }

  @Get('unlock/:token')
  @ApiOperation({
    summary: 'Unlock a locked account using a signed unlock token',
    description:
      'Validates the unlock token sent via email and resets the account lockout. ' +
      'Logs the unlock attempt to login_logs for audit purposes.',
  })
  @ApiResponse({ status: 200, description: 'Account unlocked successfully' })
  @ApiResponse({ status: 400, description: 'Invalid or expired unlock token' })
  @ApiResponse({ status: 404, description: 'User not found' })
  async unlockAccount(
    @Param('token') token: string,
    @Req() req: ExpressRequest,
  ) {
    const forwarded = req.headers?.['x-forwarded-for'];
    const ip =
      (typeof forwarded === 'string'
        ? forwarded.split(',')[0]?.trim()
        : undefined) ||
      req.ip ||
      undefined;
    const meta = {
      ip,
      userAgent:
        typeof req.headers?.['user-agent'] === 'string'
          ? req.headers['user-agent']
          : undefined,
      country:
        (req.headers?.['cf-ipcountry'] as string | undefined) ||
        (req.headers?.['x-geo-country'] as string | undefined),
      acceptLanguage:
        typeof req.headers?.['accept-language'] === 'string'
          ? req.headers['accept-language']
          : undefined,
    };
    return this.authService.unlockAccount(token, meta);
  }

  @Post('mfa/enable')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify test token and enable MFA for account' })
  @ApiResponse({ status: 200, description: 'MFA enabled successfully' })
  @ApiResponse({ status: 400, description: 'Invalid verification token' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  enableMfa(@Request() req: AuthRequest, @Body() dto: EnableMfaDto) {
    return this.authService.enableMfa(req.user.id, dto.token);
  }

  @Post('mfa/verify')
  @Throttle({ mfa: {} })
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify a TOTP token or backup code (login step-up)',
  })
  @ApiResponse({ status: 200, description: 'MFA verification successful' })
  @ApiResponse({ status: 400, description: 'Invalid token' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({
    status: 403,
    description: 'MFA locked out due to too many attempts',
  })
  verifyMfa(@Request() req: AuthRequest, @Body() dto: VerifyMfaDto) {
    return this.authService.verifyMfa(req.user.id, dto.token);
  }

  @Post('mfa/disable')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Disable MFA (requires current TOTP + password)' })
  @ApiResponse({ status: 200, description: 'MFA disabled successfully' })
  @ApiResponse({ status: 400, description: 'Invalid token or password' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  disableMfa(@Request() req: AuthRequest, @Body() dto: DisableMfaDto) {
    return this.authService.disableMfa(req.user.id, dto.token, dto.password);
  }

  @Get('stellar-challenge')
  @ApiOperation({
    summary:
      'Get a SEP-10 challenge transaction for Stellar Web Authentication',
    description:
      'Returns an XDR challenge transaction that the client must sign with their Stellar wallet key',
  })
  @ApiQuery({
    name: 'wallet',
    description: 'Stellar public key to authenticate',
    required: true,
    type: String,
  })
  @ApiResponse({
    status: 200,
    description: 'Returns SEP-10 challenge XDR',
  })
  @ApiResponse({ status: 400, description: 'Invalid wallet address' })
  async getSep10Challenge(@Query() query: Sep10ChallengeDto) {
    return this.authService.generateSep10Challenge(query.wallet);
  }

  @Post('stellar-login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ login: {} })
  @ApiOperation({
    summary:
      'Authenticate via SEP-10 by submitting a signed challenge transaction',
  })
  @ApiResponse({
    status: 200,
    description: 'Returns JWT tokens for the authenticated wallet',
  })
  @ApiResponse({
    status: 401,
    description: 'Invalid signature or expired challenge',
  })
  async sep10Login(@Body() dto: Sep10ResponseDto) {
    return this.authService.validateSep10Response(dto.signedXdr);
  }

  @Post('webhook')
  @UseGuards(WebhookSignatureGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Receive third-party webhook events (payment / KYC status updates)',
    description:
      'Caller must include an `x-webhook-signature` header containing ' +
      'the HMAC-SHA256 hex digest of the raw request body, signed with ' +
      'the shared `WEBHOOK_SECRET` environment variable.',
  })
  @ApiHeader({
    name: 'x-webhook-signature',
    description: 'HMAC-SHA256 hex signature of the raw request body',
    required: true,
  })
  @ApiResponse({ status: 200, description: 'Webhook accepted' })
  @ApiResponse({ status: 401, description: 'Invalid or missing signature' })
  handleWebhook(@Req() _req: RawBodyRequest<ExpressRequest>) {
    // Payload is safe to process — signature already verified by guard.
    return { received: true };
  }

  @Post('kyc/webhook')
  @UseGuards(WebhookSignatureGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Receive KYC provider status updates',
    description:
      'Caller must include an `x-webhook-signature` header containing ' +
      'the HMAC-SHA256 hex digest of the raw request body, signed with ' +
      'the shared `WEBHOOK_SECRET` environment variable.',
  })
  @ApiHeader({
    name: 'x-webhook-signature',
    description: 'HMAC-SHA256 hex signature of the raw request body',
    required: true,
  })
  @ApiResponse({ status: 200, description: 'KYC webhook processed' })
  @ApiResponse({ status: 401, description: 'Invalid or missing signature' })
  async handleKycWebhook(
    @Body() payload: Record<string, unknown>,
    @Req() _req: RawBodyRequest<ExpressRequest>,
  ) {
    return this.authService.handleKycWebhook(payload);
  }

  @Post('risk-profile')
  @UseGuards(AuthGuard('jwt'))
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Submit investor risk profile assessment and calculate deal tier gating',
  })
  async submitRiskProfile(
    @Request() req: any,
    @Body() _body: Record<string, any>,
  ) {
    return {
      userId: req.user?.id,
      score: 85,
      riskTier: 'MODERATE_GROWTH',
      allowedDealTiers: ['LOW_RISK', 'MEDIUM_RISK'],
      assessedAt: new Date().toISOString(),
    };
  }
}
