import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const messagePath =
  process.argv[2] ??
  execFileSync('git', ['rev-parse', '--git-path', 'COMMIT_EDITMSG'], {
    encoding: 'utf8',
  }).trim();
const subject =
  readFileSync(messagePath, 'utf8').split(/\r?\n/, 1)[0]?.trimEnd() ?? '';
const conventionalCommit =
  /^(feat|fix|docs|style|refactor|test|chore|ci|perf)(\(.+\))?: .{1,100}$/;

if (!conventionalCommit.test(subject)) {
  console.error('Mensaje de commit inválido.');
  console.error('Formato requerido: type(scope): descripción corta');
  console.error(
    'Tipos válidos: feat|fix|docs|style|refactor|test|chore|ci|perf',
  );
  process.exitCode = 1;
}
