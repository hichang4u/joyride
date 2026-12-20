import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

test('Android protocol bundle evaluates as one script', () => {
  const asset = name => readFileSync(new URL('../kernel/runtime/skydive/' + name, import.meta.url), 'utf8');
  const code = ['commands', 'android', 'session', 'peer'].map(name =>
    asset(name + '.mjs').split(/\r\n?|\n/)
      .filter(line => {
        if (!line.startsWith('import ')) return true;
        assert.match(line, /['"][^'"]+['"](?: with \{.*\})?;?\s*$/, 'Expected a single-line import');
        return false;
      })
      .map(line => line.replace(/^export /, '')).join('\n')
  ).join('\n');
  runInNewContext('const timing = ' + asset('timing.json') + ';\n' + code + '\nvoid 0;', {utf8Size: Buffer.byteLength});
});
