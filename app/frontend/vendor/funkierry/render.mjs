import { writeFileSync } from 'node:fs';
import { homePlate } from './plates.ts';

// Extract only the upstream construction sheet. Both discs have r=236;
// the upstream centre (520,470) maps to Orderly's SVG centre (500,500).
const sheets = homePlate().match(/<svg class="pl-sheet pl-construct"[^>]*>([\s\S]*?)<\/svg>/g) ?? [];
if (sheets.length !== 1) throw new Error('Expected one home construction sheet');
const geometry = sheets[0].replace(/^<svg[^>]*>|<\/svg>$/g, '');
if (!/<path\b/.test(geometry) || !/<text\b/.test(geometry) || /<(?!\/?(?:g|path|rect|text)\b)|\b(?:href|on[a-z]+\s*=)|url\(/i.test(geometry)) throw new Error('Unexpected authored construction sheet');
const markup = '<svg class="pl-construct" viewBox="0 0 1000 1000" aria-hidden="true" focusable="false"><g transform="translate(-20 30)">' + geometry + '</g></svg>';
writeFileSync('app/frontend/src/chronicle-funkierry-plate.js', '// Generated from the Funkierry home construction sheet; see app/frontend/vendor/funkierry/README.md.\nexport const funkierryBlueprint = ' + JSON.stringify(markup) + ';\n');
