/**
 * pls release - Create tag and GitHub Release.
 */

import { parseArgs } from '@std/cli/parse-args';
import { LocalGit } from '../clients/git/local.ts';
import { GitHub } from '../clients/github.ts';
import { releaseWorkflow } from '../workflows/pr-release.ts';
import { loadConfig } from '../domain/config.ts';
import { PlsError } from '../lib/error.ts';
import { checkPositionals, rejectUnknownOptions } from './args.ts';
import * as runtime from '../lib/runtime.ts';
import * as output from './output.ts';

const HELP = `
${output.bold('pls release')} - Create tag and GitHub Release

${output.bold('USAGE:')}
  pls release [OPTIONS]

${output.bold('OPTIONS:')}
  --owner <owner>       GitHub repository owner
  --repo <repo>         GitHub repository name
  --token <token>       GitHub token (or set GITHUB_TOKEN)
  --publish <command>   Publish the release: a shell command run after the tag is
                        created and before the GitHub Release, with PLS_VERSION and
                        PLS_TAG set
  --json-output <path>  Write structured JSON result to file
  --help                Show this help

${output.bold('DESCRIPTION:')}
  Creates annotated tag and GitHub Release for the current version.

  Runs on every push to main for self-healing:
  - If tag exists: no-op (success)
  - If tag missing: creates it (self-heals from previous failure)

  For Strategy B (next branch pattern), also syncs the base branch
  onto the target branch after release.

  With --publish, the GitHub Release is created only once the command
  succeeds. A tag without its GitHub Release is completed by the next run,
  so a publish that failed is run again on the next push. The command also
  runs again when it succeeded and creating the GitHub Release then failed:
  it has to accept a version that is already published.

${output.bold('EXAMPLES:')}
  pls release                 # Create release for current version
`;

export async function release(args: string[]): Promise<void> {
  const parsed = parseArgs(args, {
    // release has no dry run. --execute is taken and changes nothing, so that
    // the flag the other commands need is not an error here.
    boolean: ['help', 'execute'],
    string: ['owner', 'repo', 'token', 'publish', 'json-output'],
    unknown: rejectUnknownOptions('pls release'),
  });
  checkPositionals('pls release', parsed._, 0);

  if (parsed.help) {
    output.help(HELP);
    return;
  }

  output.header('📦 pls release');

  // Get repo info
  const git = await LocalGit.open();
  let owner = parsed.owner;
  let repo = parsed.repo;

  if (!owner || !repo) {
    const remoteInfo = await git.getRemoteInfo();
    if (remoteInfo) {
      owner = owner || remoteInfo.owner;
      repo = repo || remoteInfo.repo;
    }
  }

  if (!owner || !repo) {
    throw new PlsError(
      'Could not detect repository. Use --owner and --repo',
      'NO_REPO_INFO',
    );
  }

  output.info('Repository', `${owner}/${repo}`);

  // Load config
  const configContent = await git.readFile('.pls/config.json');
  const config = loadConfig(configContent);

  if (config.strategy === 'next') {
    output.info('Strategy', `${config.baseBranch} → ${config.targetBranch}`);
  }

  // Create GitHub client
  const token = parsed.token || runtime.env('GITHUB_TOKEN') || '';
  const github = new GitHub({ owner, repo, token, apiUrl: runtime.env('GITHUB_API_URL') });

  const publishCommand = parsed.publish;
  if (publishCommand !== undefined && !publishCommand.trim()) {
    throw new PlsError(
      '--publish needs the command that publishes the release, for example ' +
        '--publish "npm publish".',
      'MISSING_OPTION_VALUE',
      { option: 'publish' },
    );
  }
  const publish = publishCommand
    ? async ({ version, tag }: { version: string; tag: string }) => {
      output.info('Publish', publishCommand);
      const code = await runtime.runShell(publishCommand, { PLS_VERSION: version, PLS_TAG: tag });
      if (code !== 0) {
        throw new PlsError(
          `the publish command exited with code ${code}: ${publishCommand}`,
          'PUBLISH_COMMAND_FAILED',
          { command: publishCommand, code },
        );
      }
    }
    : undefined;

  // Execute workflow
  const result = await releaseWorkflow(git, github, { config, publish });

  // Write JSON output if requested
  if (parsed['json-output']) {
    await output.writeJsonOutput(parsed['json-output'], result);
  }

  // Output results
  if (!result.version) {
    output.warn('No version found to release');
    return;
  }

  output.info('Version', result.version);

  if (result.alreadyExists) {
    output.info('Tag', `${result.tag} (exists)`);

    if (result.published) output.success(`Published ${result.tag}`);
    if (result.url) {
      output.success(`Release: ${result.url}`);
    } else {
      console.log();
      console.log('Already released. Nothing to do.');
    }

    // Still show branch sync result
    if (config.strategy === 'next') {
      showBranchSyncResult(result.branchSynced, result.branchSyncError, config);
    }
    return;
  }

  if (result.released) {
    if (result.published) output.success(`Published ${result.tag}`);
    if (result.recovered) {
      output.release(result.tag!, result.url);
      console.log(output.yellow('   (recovered from previous failure)'));
    } else {
      output.release(result.tag!, result.url);
    }

    // Show branch sync result for Strategy B
    if (config.strategy === 'next') {
      showBranchSyncResult(result.branchSynced, result.branchSyncError, config);
    }
  }
}

/**
 * Display branch sync result.
 */
function showBranchSyncResult(
  synced: boolean,
  error: string | null,
  config: { baseBranch: string; targetBranch: string },
): void {
  console.log();
  if (synced) {
    console.log(
      output.green(`✓ Synced ${config.baseBranch} onto ${config.targetBranch}`),
    );
  } else if (error) {
    console.log(output.yellow(`⚠️  Branch sync: ${error}`));
  }
}
