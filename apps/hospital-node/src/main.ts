import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // FHIR impose son propre type de media : sans cela, un client FHIR qui
  // envoie `application/fhir+json` verrait son corps ignore silencieusement.
  app.useBodyParser('json', { type: ['application/json', 'application/fhir+json'] });

  // Express calcule un ETag par hachage du corps. En FHIR, l ETag doit
  // porter le numero de version de la ressource : c est lui qui sert au
  // verrouillage optimiste. On desactive donc celui d Express.
  app.set('etag', false);

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  console.log(`hospital-node ecoute sur http://localhost:${port}`);
}

void bootstrap();
