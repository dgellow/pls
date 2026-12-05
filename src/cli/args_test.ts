import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs } from '@std/cli/parse-args';
import { PlsError } from '../lib/error.ts';
import { checkPositionals, rejectUnknownOptions } from './args.ts';

function parse(args: string[]): { _: (string | number)[]; execute: boolean; base?: string } {
  return parseArgs(args, {
    boolean: ['execute'],
    string: ['base'],
    unknown: rejectUnknownOptions('pls prep'),
  });
}

test('rejectUnknownOptions', async (t) => {
  await t.test('lets the options of the command through', () => {
    const parsed = parse(['--execute', '--base=next']);
    assert.equal(parsed.execute, true);
    assert.equal(parsed.base, 'next');
  });

  await t.test('refuses an option the command does not define', () => {
    for (const arg of ['--exceute', '--base-branch=next', '-x', '--no-execute']) {
      assert.throws(() => parse([arg]), (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.equal(error.code, 'UNKNOWN_OPTION', arg);
        assert.equal(error.message.includes(`"${arg}"`), true, error.message);
        assert.equal(error.message.includes('`pls prep --help`'), true, error.message);
        return true;
      });
    }
  });

  await t.test('says so when an option is written with = and no value', () => {
    for (const arg of ['--base=', '--execute=']) {
      assert.throws(() => parse([arg]), (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.equal(error.code, 'MISSING_OPTION_VALUE', arg);
        assert.equal(error.message.includes(`Option "${arg.slice(0, -1)}" has no value`), true);
        return true;
      });
    }
  });

  await t.test('keeps positional arguments for checkPositionals', () => {
    assert.deepEqual(parse(['extra', '--execute'])._, ['extra']);
  });
});

test('checkPositionals', async (t) => {
  await t.test('accepts as many arguments as the command takes', () => {
    checkPositionals('pls prep', [], 0);
    checkPositionals('pls transition', ['beta'], 1);
  });

  await t.test('names the first argument that is too many', () => {
    assert.throws(() => checkPositionals('pls transition', ['beta', 'rc'], 1), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'UNEXPECTED_ARGUMENT');
      assert.equal(error.message.includes('"rc"'), true, error.message);
      assert.equal(error.message.includes('`pls transition --help`'), true, error.message);
      return true;
    });
  });

  await t.test('calls a stray word after plain `pls` an unknown command', () => {
    assert.throws(() => checkPositionals('pls', ['relase'], 0), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'UNKNOWN_COMMAND');
      assert.equal(error.message.includes('"relase"'), true, error.message);
      assert.equal(
        error.message.includes('init, prep, sync, release, transition'),
        true,
        error.message,
      );
      return true;
    });
  });

  await t.test('covers arguments after --, which never reach the unknown callback', () => {
    const parsed = parse(['--', '--execute']);
    assert.throws(() => checkPositionals('pls prep', parsed._, 0), PlsError);
  });
});
