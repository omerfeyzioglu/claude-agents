import { parsePartialWrite as p } from '../src/runtime.js';
const cases: [string, any][] = [
  ['{"file_path":"/w/public/index.html","content":"<html><bo', { file: '/w/public/index.html', content: '<html><bo' }],
  ['{"file_path":"a.html","content":"line1\\nli', { file: 'a.html', content: 'line1\nli' }],
  ['{"file_path":"a.html","content":"x\\', { file: 'a.html', content: 'x' }],
  ['{"file_path":"a.html","content":"\\u00e', { file: 'a.html', content: '' }],
  ['{"file_path":"a.html","content":"say \\"hi\\" ok"}', { file: 'a.html', content: 'say "hi" ok' }],
  ['{"file_pa', { file: undefined }],
];
let bad = 0;
for (const [i, want] of cases) { const got = p(i); if (JSON.stringify(got) !== JSON.stringify(want)) { bad++; console.log('FAIL', i, got); } }
console.log(bad ? `${bad} failed` : 'parsePartialWrite: all ok');
