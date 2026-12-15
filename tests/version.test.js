// Garde-fou de déploiement : index.html et sw.js doivent référencer la MÊME version de utils.js.
// (sinon, après une mise à jour, le navigateur pourrait associer un nouvel index.html à un ancien utils.js en cache)
const fs = require('fs');
const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

describe('Cohérence des versions de déploiement', () => {
  const sw = read('sw.js'), html = read('index.html');
  const swVersion = (sw.match(/const APP_VERSION\s*=\s*'([^']+)'/) || [])[1];
  const htmlVersion = (html.match(/assets\/utils\.js\?v=([\d.]+)/) || [])[1];

  test('sw.js déclare une version', () => { expect(swVersion).toBeDefined(); });
  test('index.html charge utils.js avec cette même version (?v=)', () => { expect(htmlVersion).toBe(swVersion); });
  test('le service worker précharge utils.js sous cette même URL versionnée', () => { expect(sw).toContain('./assets/utils.js?v=${APP_VERSION}'); });
  test('aucune ressource externe ne bloque le démarrage (pas de <script src> distant synchrone)', () => {
    const blocking = html.match(/<script\s+src="https?:\/\/[^"]+"\s*>/g) || [];
    expect(blocking).toEqual([]);
  });
  test('la feuille de style des polices est chargée sans bloquer le premier affichage', () => {
    const link = (html.match(/<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com[^>]*>/) || [''])[0];
    expect(link).toContain('media="print"');
    expect(link).toContain("onload=");
  });
});
