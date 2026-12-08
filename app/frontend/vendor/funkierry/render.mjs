import { writeFileSync } from 'node:fs';
import { homePlate } from './plates.ts';

// The original plate geometry. Move the inline base ray fill to scoped CSS
// so the original scan override works without !important in the theme.
const markup = homePlate().replace(/(<path class="hp-ray" style=")--i:(\d+);fill:var\(--pl-ink\);/g, '$1--i:$2;');
if (!markup.includes('pl-construct') || !markup.includes('hp-disc') || /<script|<foreignObject|url\((?!#)|\bon[a-z]+\s*=/i.test(markup)) throw new Error('Unexpected authored home-plate output');
writeFileSync('app/frontend/src/chronicle-funkierry-plate.js', '// Generated from Funkierry homePlate; see app/frontend/vendor/funkierry/README.md.\nexport const funkierryHomePlate = ' + JSON.stringify(markup) + ';\n');
