
import { readFileSync, writeFileSync } from 'node:fs';
import { homePlate } from './plates.ts';

// Keep all geometry and timing in the upstream implementation.
// The legacy declaration was inline + !important. Move its base fill
// into the stylesheet for the same cascade without !important in a theme.
const markup=homePlate().replace(/(<path class="hp-ray" style=")--i:(\d+);fill:var\(--pl-ink\);/g,'$1--i:$2;');
if (!markup.includes('pl-construct') || !markup.includes('hp-disc') || /<script|<foreignObject|url\((?!#)|\bon[a-z]+\s*=/i.test(markup)) throw new Error('Unexpected authored home-plate output');
writeFileSync('app/frontend/src/chronicle-funkierry-plate.js','// Generated from Funkierry homePlate; see app/frontend/vendor/funkierry/README.md.\nexport const funkierryHomePlate = '+JSON.stringify(markup)+';\n');
if(process.argv.length>2){
 const graphic=readFileSync(process.argv[2]+'/graphic.css','utf8').split(/\r?\n/);
 const style=readFileSync(process.argv[2]+'/style.css','utf8').split(/\r?\n/);
 const upstream=[
   ...graphic.slice(560,592),
   ...graphic.slice(600,608),
   style.find(line=>line.startsWith('@keyframes scanline{')),
 ].filter(line=>line && !line.startsWith('.theme-blueprint') && !line.startsWith('.assemble .pl-num') && !line.startsWith('@keyframes pl-num'));
 if(!upstream.some(line=>line.includes('1.8s'))||!upstream.some(line=>line.includes('translate(calc(var(--mx)*var(--d)*-34px)')))throw new Error('Upstream CSS range mismatch');
 const s='html[data-theme="living-chronicle"][data-motion="gentle"] .chronicle-dial[data-idle]';
 const r=s+' .chronicle-reference';
 const scoped=upstream.map(line=>{
  if(line.startsWith('@keyframes')||line.startsWith('/*'))return '    '+line;
  if(line.startsWith(':root'))return '        '+r+line.slice(5);
  if(line.startsWith('.plate-host:hover '))return '        '+s+'.home-scan .chronicle-reference .home-plate .pl-construct{opacity:1}';
  return ('        '+r+' '+line.replaceAll('}.pl-sheet','}'+r+' .pl-sheet').replaceAll('}.pl-twinkle','}'+r+' .pl-twinkle'))
   .replace(r+' .assemble ',s+'[data-assemble] .chronicle-reference ')
   .replace(r+' .home-scan ',s+'.home-scan .chronicle-reference ')
   .replace('inset:7% 10% 1% 35%;','inset:0;').replace('!important','')
   .replace('animation:art-enter 1.5s cubic-bezier(.19,1,.22,1) both','');
 }).join('\n');
 const bridge=[
 '    html[data-theme="living-chronicle"] :is(.chronicle-reference,.chronicle-reference-hit) { display: none; }',
 '',
 '    @media (min-width: 1100px) and (min-height: 720px) {',
 '        '+r+' {',
 '            display: block; position: absolute; inset: 0; z-index: 2;',
 '            background: var(--pl-paper); pointer-events: none; --cobalt: var(--pl-cobalt);',
 '            opacity: 0; visibility: hidden;',
 '            transition: opacity .35s, visibility 0s linear .35s;',
 '        }',
 '        '+s+':is(.home-scan, [data-assemble]) .chronicle-reference {',
 '            opacity: 1; visibility: visible; transition-delay: 0s;',
 '        }',
 '        '+r+' .hp-ray { fill: var(--pl-ink); }',
 '        '+s+':hover .chronicle-depth-card { --d: .98; }',
 '        '+s+':hover .chronicle-depth-bird { --d: 1.2; }',
 '        '+s+':hover .chronicle-depth-halo { --d: .5; }',
 '        '+s+' :is(.chronicle-depth-card, .chronicle-depth-bird, .chronicle-depth-halo) {',
 '            translate: calc(var(--mx, 0)*var(--d, 0)*-34px) calc(var(--my, 0)*var(--d, 0)*-22px);',
 '            transition: translate .7s cubic-bezier(.19,1,.22,1);',
 '        }',
 scoped,
 '    }',
 '',
 '    @media (min-width: 1100px) and (min-height: 720px) and (hover: hover) and (pointer: fine) {',
 '        '+s+' .chronicle-reference-hit {',
 '            display: block; position: absolute; inset: 0; width: 100%; height: 100%; z-index: 4;',
 '            pointer-events: none;',
 '        }',
 '        '+s+' .chronicle-reference-hit .chronicle-blueprint-hit { fill: transparent; pointer-events: fill; }',
 '    }',
 ].join('\n');
 writeFileSync('themes/living-chronicle/funkierry-plate.css','/* Funkierry, the-masses-travels; original CSS rules scoped to the Orderly home. See THIRD_PARTY_NOTICES.md. */\n@layer orderly.theme {\n'+bridge+'\n}\n');
}
