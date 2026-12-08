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
const seal = '<g class="chronicle-blueprint-ink" transform="translate(-20 30)">' + seals[0].replaceAll('var(--pl-paper)', 'var(--chronicle-blueprint-ink)').replace(/stroke-width:[\d.]+/, 'stroke-width:1.15').replaceAll('style="fill:var(--chronicle-blueprint-ink)"', 'style="fill:none"') + '</g>';
// Extract both ink passes from the actual upstream disc sheet, not a synthetic circle.
const discSheet = plate.match(/<path class="hp-disc"[\s\S]*?<\/svg>/)?.[0] ?? '';
const rimPaths = [...discSheet.matchAll(/<path d="([MCZmc-z0-9.,\s-]+)"(?: transform="translate\(1\.6 1\.1\)")? style="fill:none;stroke:var\(--pl-ink\);stroke-width:1\.38(?:;opacity:\.26)?"\/>/g)];
if (rimPaths.length !== 2 || rimPaths[0][1] !== rimPaths[1][1] || !rimPaths[1][0].includes('translate(1.6 1.1)')) throw new Error('Expected the two original ink passes');
const inkedRim = rimPaths.map(([path]) => path.replace('var(--pl-ink)', 'var(--chronicle-blueprint-ink)')).join('');
const guide = '<path class="chronicle-blueprint-rim-guide" d="' + rimPaths[0][1] + '" transform="translate(520 470) scale(.955) translate(-520 -470)" fill="none" stroke="var(--chronicle-blueprint-ink)" stroke-width=".8" stroke-dasharray="2 6" opacity=".55"/>';
const rim = '<g class="chronicle-blueprint-rim" transform="translate(-20 30)">' + inkedRim + guide + '</g>';
writeFileSync('app/frontend/src/chronicle-funkierry-plate.js', '// Generated from the Funkierry home construction sheet; see app/frontend/vendor/funkierry/README.md.\nexport const funkierryBlueprint = ' + JSON.stringify(markup) + ';\nexport const funkierrySeal = ' + JSON.stringify(seal) + ';\nexport const funkierryRim = ' + JSON.stringify(rim) + ';\n');
