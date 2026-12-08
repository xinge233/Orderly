import { writeFileSync } from 'node:fs';
import { homePlate } from './plates.ts';

// Extract only the upstream construction sheet. Both discs have r=236;
// the upstream centre (520,470) maps to Orderly's SVG centre (500,500).
const plate = homePlate();
const sheets = plate.match(/<svg class="pl-sheet pl-construct"[^>]*>([\s\S]*?)<\/svg>/g) ?? [];
if (sheets.length !== 1) throw new Error('Expected one home construction sheet');
const geometry = sheets[0].replace(/^<svg[^>]*>|<\/svg>$/g, '');
if (!/<path\b/.test(geometry) || !/<text\b/.test(geometry) || /<(?!\/?(?:g|path|rect|text)\b)|\b(?:href|on[a-z]+\s*=)|url\(/i.test(geometry)) throw new Error('Unexpected authored construction sheet');
const splitAt = geometry.indexOf('<text');
if (splitAt < 0 || !geometry.slice(0, splitAt).trim().endsWith('</g>')) throw new Error('Expected construction geometry followed by labels');
const linework = geometry.slice(0, splitAt);
const labels = geometry.slice(splitAt);
const markup = '<svg class="pl-construct" viewBox="0 0 1000 1000" aria-hidden="true" focusable="false"><g class="chronicle-construction-lines"><g transform="translate(-20 30)">' + linework + '</g></g><g class="chronicle-construction-labels" transform="translate(-20 30)">' + labels + '</g></svg>';
const seals = plate.match(/<g transform="translate\(408 340\) scale\(1\.4\)" style="fill:none;stroke:var\(--pl-paper\);stroke-width:[\d.]+">[\s\S]*?<\/g>/g) ?? [];
if (seals.length !== 1 || /<(?!\/?(?:g|path|circle)\b)|\b(?:href|on[a-z]+\s*=)|url\(/i.test(seals[0])) throw new Error('Unexpected authored seal linework');
const seal = '<g class="chronicle-blueprint-ink" transform="translate(-20 30)">' + seals[0].replaceAll('var(--pl-paper)', 'var(--chronicle-blueprint-ink)') + '</g>';
writeFileSync('app/frontend/src/chronicle-funkierry-plate.js', '// Generated from the Funkierry home construction sheet; see app/frontend/vendor/funkierry/README.md.\nexport const funkierryBlueprint = ' + JSON.stringify(markup) + ';\nexport const funkierrySeal = ' + JSON.stringify(seal) + ';\n');
