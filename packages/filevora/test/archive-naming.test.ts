import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildArchiveEntryNames,
  sanitizeArchivePath,
  sanitizeArchiveSegment,
  uniquifyArchiveNames,
} from '../dist/archive/naming.js';

test('sanitizeArchivePath blocks zip-slip and absolute paths', () => {
  assert.equal(sanitizeArchivePath('/etc/passwd'), 'etc/passwd');
  assert.equal(sanitizeArchivePath('..\\..\\secret.txt'), 'secret.txt');
  assert.equal(sanitizeArchivePath('foo/../../bar/baz.txt'), 'bar/baz.txt');
  assert.equal(sanitizeArchivePath('///only/leaf'), 'only/leaf');
});

test('sanitizeArchiveSegment handles Windows reserved names and controls', () => {
  assert.equal(sanitizeArchiveSegment('CON.txt'), '_CON.txt');
  assert.equal(sanitizeArchiveSegment('com1'), '_com1');
  assert.equal(sanitizeArchiveSegment('a\u0000b'), 'ab');
  assert.equal(sanitizeArchiveSegment('bad<name>'), 'badname');
});

test('uniquifyArchiveNames adds numeric suffixes', () => {
  const names = uniquifyArchiveNames([
    'photos/one.jpg',
    'photos/one.jpg',
    'two.txt',
    'two.txt',
    'two.txt',
  ]);
  assert.deepEqual(names, [
    'photos/one.jpg',
    'photos/one (2).jpg',
    'two.txt',
    'two (2).txt',
    'two (3).txt',
  ]);
});

test('buildArchiveEntryNames supports id naming and folders', () => {
  const names = buildArchiveEntryNames(
    [
      {
        fileId: 'fil_abc',
        originalFilename: 'pic.PNG',
        mime: 'image/png',
        createdAt: '2026-12-15T10:00:00.000Z',
      },
    ],
    { naming: 'id', folders: 'date' },
  );
  assert.equal(names[0], '2026/12/fil_abc.png');
});

test('naming fuzz never emits traversal segments', () => {
  const seeds = [
    '../x',
    '..\\x',
    '/etc/passwd',
    'a/../../b',
    '....//....//x',
    'C:\\windows\\x',
    '\u0000\u0001name',
    'CON',
    'nul.txt',
    'lpt9.dat',
    'name<>:"|?*',
    `${'a/'.repeat(40)}leaf.txt`,
    '.',
    '..',
    '...',
  ];
  for (let i = 0; i < 500; i += 1) {
    const raw =
      seeds[i % seeds.length]! +
      (i % 7 === 0 ? '/../extra' : '') +
      String.fromCharCode(31 + (i % 95));
    const path = sanitizeArchivePath(raw);
    assert.ok(!path.includes('..'), `traversal in ${JSON.stringify(path)}`);
    assert.ok(!path.startsWith('/'), `absolute ${JSON.stringify(path)}`);
    for (const part of path.split('/')) {
      assert.ok(part !== '.' && part !== '..');
      for (const char of part) {
        const code = char.charCodeAt(0);
        assert.ok(code > 31 && code !== 127);
      }
    }
  }
});
