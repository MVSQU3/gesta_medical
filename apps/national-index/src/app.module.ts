import { Module } from '@nestjs/common';
import { DatabaseModule } from './db/database.module.js';
import { IdentityModule } from './modules/identity/identity.module.js';
import { RegistryModule } from './modules/registry/registry.module.js';

@Module({ imports: [DatabaseModule, IdentityModule, RegistryModule] })
export class AppModule {}
