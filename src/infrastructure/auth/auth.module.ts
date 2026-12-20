import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { SessionValidatorService } from './session-validator.service.js';

@Module({
  imports: [HttpModule],
  providers: [
    { provide: 'SESSION_VALIDATOR', useClass: SessionValidatorService },
  ],
  exports: ['SESSION_VALIDATOR'],
})
export class AuthModule {}
