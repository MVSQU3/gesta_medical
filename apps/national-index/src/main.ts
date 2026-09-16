import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Port distinct du noeud hospitalier : les deux tournent cote a cote en
  // developpement, et devront pouvoir le faire sur une meme machine de demo.
  const port = Number(process.env['PORT_NATIONAL'] ?? 3100);
  await app.listen(port);
  console.log(`national-index ecoute sur http://localhost:${port}`);
}

void bootstrap();
