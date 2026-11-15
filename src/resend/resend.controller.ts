import {
  Controller,
  NotFoundException,
  Post,
  UseGuards,
} from '@nestjs/common';
import { JwtGuard } from 'src/auth/guards/jwt.guard';
import { EmailResendService } from './resend.service';

@Controller('resend')
@UseGuards(JwtGuard)
export class ResendController {
  constructor(private readonly emailResendService: EmailResendService) {}

  /** Solo para desarrollo: en producción el endpoint no existe. */
  @Post('test-email')
  async sendTestEmail() {
    if (process.env.NODE_ENV === 'production') throw new NotFoundException();
    return this.emailResendService.sendTestEmail();
  }
}
