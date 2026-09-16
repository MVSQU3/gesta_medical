import 'reflect-metadata';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  /*
   * Console d'identitovigilance, servie par l'application elle-meme.
   *
   * Pourquoi ici plutot que dans une application front separee :
   *
   *   - MEME ORIGINE que l'API. Le jeton d'un agent qui fusionne des identites
   *     ne traverse aucune origine tierce, et il n'y a aucun CORS a ouvrir sur
   *     le registre national d'identite.
   *   - AUCUNE ETAPE DE CONSTRUCTION. Une page, aucune dependance, aucun
   *     chargement distant : la console reste disponible quand le reseau ne
   *     l'est pas — ce qui est la situation normale, pas l'exception.
   *   - Cela ne prejuge pas du frontend Angular prevu en phase 4, qui vise les
   *     soignants et les patients. Ceci est un outil interne, pour une poignee
   *     d'agents d'identitovigilance.
   *
   * Le chemin est resolu depuis __dirname (donc depuis dist/), jamais depuis le
   * repertoire courant : l'application doit demarrer de n'importe ou.
   */
  app.useStaticAssets(join(__dirname, '..', 'public'));

  // Port distinct du noeud hospitalier : les deux tournent cote a cote en
  // developpement, et devront pouvoir le faire sur une meme machine de demo.
  const port = Number(process.env['PORT_NATIONAL'] ?? 3100);
  await app.listen(port);
  console.log(`national-index ecoute sur http://localhost:${port}`);
}

void bootstrap();
