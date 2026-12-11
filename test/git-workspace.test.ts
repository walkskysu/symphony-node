import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { GitWorkspace, gitDiagnostic } from '../src/git-workspace.js';
import { githubAutomationConfig } from '../src/github-config.js';
import { resolveConfig } from '../src/workflow.js';
import { temp, issue, quiet } from './helpers.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function emptyRemote() {
  const root = await temp(), remote = path.join(root, 'remote.git'), work = path.join(root, 'work');
  git(root, 'init', '--bare', '-b', 'trunk', remote);
  const config = resolveConfig({ workspace: { root: work }, tracker: { kind: 'github', required_labels: ['symphony'], provider: { repo: 'owner/repo', api_key: 'fake', automation: { enabled: true, test_command: 'node --version' } } } }, path.join(root, 'WORKFLOW.md'));
  const create = async (n: number) => {
    const workspace = path.join(work, String(n));
    await mkdir(workspace, { recursive: true });
    const context = { issue: issue({ id: 'owner/repo#' + n }), workspace, signal: new AbortController().signal, log: quiet };
    return new GitWorkspace(context, config, githubAutomationConfig(config)!, 'owner/repo', n, remote, 'fake', []);
  };
  return { remote, work, create };
}

test('empty remote gets one empty root across concurrent issues and retries', { timeout: 30000 }, async () => {
  const { remote, work, create } = await emptyRemote();
  const a = await create(1), b = await create(2);
  const workspace = path.join(work, '1');
  await writeFile(path.join(workspace, '.env'), 'private');
  await Promise.all([a.prepare('trunk'), b.prepare('trunk')]);
  const sha = git(remote, 'rev-parse', 'trunk');
  assert.equal(git(remote, 'ls-tree', '-r', 'trunk'), '');
  assert.equal(git(remote, 'rev-list', '--count', 'trunk'), '1');
  assert.equal(git(workspace, 'rev-parse', 'symphony/issue-1'), sha);
  assert.equal(git(path.join(work, '2'), 'rev-parse', 'symphony/issue-2'), sha);
  await (await create(1)).prepare('trunk');
  assert.equal(git(remote, 'rev-parse', 'trunk'), sha);
  assert.equal(await readFile(path.join(workspace, '.env'), 'utf8'), 'private');
});

test('missing base on nonempty remote reports Git stderr without creating a branch', async () => {
  const { remote, create } = await emptyRemote();
  await (await create(1)).prepare('trunk');
  await assert.rejects((await create(2)).prepare('missing'), { category: 'git_failed', message: /git fetch failed .*refs\/heads\/missing/ });
  assert.equal(git(remote, 'branch', '--format=%(refname:short)'), 'trunk');
  git(remote, 'tag', 'saved', 'trunk');
  git(remote, 'update-ref', '-d', 'refs/heads/trunk');
  await assert.rejects((await create(3)).prepare('trunk'), { category: 'git_failed' });
  assert.equal(git(remote, 'branch', '--list'), '');
});

test('Git diagnostics redact credentials before truncation and keep the fatal message', () => {
  const token = 'secret+value';
  const basic = Buffer.from('x-access-token:' + token).toString('base64');
  const result = gitDiagnostic(['x'.repeat(2000), token, encodeURIComponent(token), basic, 'Authorization: Bearer private',
    'https://user:password@example.org/repo?key=hidden', 'ghp_unknown', 'fatal: access denied'].join('\n'), token);
  assert.doesNotMatch(result, /secret|private|password|hidden|unknown/);
  assert.ok(!result.includes(basic) && result.length <= 1500);
  assert.match(result, /fatal: access denied/);
});

test('real local Git: isolated branch, mandatory checks, push, retry reuse and no secret file commits', { timeout: 30000 }, async () => {
  const root = await temp(), remote = path.join(root, 'remote.git'), seed = path.join(root, 'seed'), workspace = path.join(root, 'work', 'issue');
  await mkdir(seed); await mkdir(workspace, { recursive: true });
  git(root, 'init', '--bare', remote); git(seed, 'init', '-b', 'main');
  await writeFile(path.join(seed, 'check.cjs'), "if(require('node:fs').readFileSync('value.txt','utf8') !== 'fixed') process.exit(1)");
  await writeFile(path.join(seed, 'value.txt'), 'broken'); git(seed, 'add', '.'); git(seed, 'commit', '-m', 'initial'); git(seed, 'push', remote, 'HEAD:refs/heads/main');
  const config = resolveConfig({ workspace: { root: path.join(root, 'work') }, tracker: { kind: 'github', required_labels: ['symphony'], provider: { repo: 'owner/repo', api_key: 'fake', automation: { enabled: true, test_command: 'node check.cjs' } } } }, path.join(root, 'WORKFLOW.md'));
  const context = { issue: issue({ id: 'owner/repo#7' }), workspace, signal: new AbortController().signal, log: quiet };
  const create = () => new GitWorkspace(context, config, githubAutomationConfig(config)!, 'owner/repo', 7, remote, 'fake', ['GITHUB_TOKEN']);
  let manager = create(); await manager.prepare('main');
  await assert.rejects(manager.publish('Fix'), { category: 'checks_failed' });
  assert.equal(git(root, '--git-dir', remote, 'branch', '--list', 'symphony/*'), '');
  await writeFile(path.join(workspace, 'value.txt'), 'fixed');
  const published = await manager.publish('Fix'); assert.equal(published.branch, 'symphony/issue-7');
  assert.equal(git(root, '--git-dir', remote, 'show', 'symphony/issue-7:value.txt'), 'fixed');
  assert.equal(git(root, '--git-dir', remote, 'show', 'main:value.txt'), 'broken');
  manager = create(); await manager.prepare('main'); const retried = await manager.publish('Fix again'); assert.equal(retried.sha, published.sha);
  assert.ok(!(await readFile(path.join(workspace, '.git', 'config'), 'utf8')).includes('Authorization'));
  git(seed, 'fetch', remote, 'refs/heads/symphony/issue-7'); git(seed, 'checkout', '-b', 'review', 'FETCH_HEAD');
  await writeFile(path.join(seed, 'review.txt'), 'reviewer change'); git(seed, 'add', '.'); git(seed, 'commit', '-m', 'Review change'); git(seed, 'push', remote, 'HEAD:refs/heads/symphony/issue-7');
  await writeFile(path.join(workspace, 'local.txt'), 'preserve');
  await assert.rejects(manager.prepare('main', true), { category: 'git_revision_conflict' });
  assert.equal(await readFile(path.join(workspace, 'local.txt'), 'utf8'), 'preserve');
  git(workspace, 'stash', 'push', '--include-untracked');
  await manager.prepare('main', true); assert.equal(await readFile(path.join(workspace, 'review.txt'), 'utf8'), 'reviewer change');
  git(workspace, 'stash', 'pop');
  await writeFile(path.join(workspace, '.env'), 'GITHUB_TOKEN=do-not-commit'); await assert.rejects(manager.publish('Unsafe'), { category: 'sensitive_file_in_commit' });
});
