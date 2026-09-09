import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { IdentityController } from './identity.controller.js';
import { IdentityService } from './identity.service.js';

/**
 * Admission et identite locale.
 *
 * Depend d AccessModule pour DeskGuard : aucune route du guichet n est
 * servie sans jeton verifie et sans trace d audit.
 */
@Module({
  imports: [AccessModule],
  controllers: [IdentityController],
  providers: [IdentityService],
  exports: [IdentityService],
})
export class IdentityModule {}
