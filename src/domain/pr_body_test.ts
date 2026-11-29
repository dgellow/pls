/**
 * Tests for PR body generation and parsing.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import {
  generateBootstrapPRBody,
  generateOptions,
  generateOptionsBlock,
  generatePRBody,
  getSelectedVersion,
  getUserOverride,
  parseOptionsBlock,
  untypedCommitsNote,
  updatePRBody,
} from './pr-body.ts';
import type { Commit, CommitType, VersionBump, VersionOption } from './types.ts';
import type { DescriptionFormat } from './vcs.ts';

const makeCommit = (type: CommitType | null, description: string): Commit => ({
  rev: 'abc123',
  type,
  scope: null,
  description,
  breaking: false,
  breakingNotes: [],
  body: null,
  merge: false,
});

/** References a commit by its revision, as GitHub does. */
const format: DescriptionFormat = {
  commitReference: (rev) => rev,
  maxLength: 65_536,
  fileUrl: (path, rev) => `https://host.test/blob/${rev}/${path}`,
};

const makeBump = (from: string, to: string, type: 'major' | 'minor' | 'patch'): VersionBump => ({
  from,
  to,
  type,
  commits: [makeCommit('feat', 'test feature')],
});

Deno.test('generateOptions', async (t) => {
  await t.step('generates options for minor bump from stable', () => {
    const bump = makeBump('1.0.0', '1.1.0', 'minor');
    const options = generateOptions(bump);

    // First option is the calculated bump (selected)
    assertEquals(options[0].version, '1.1.0');
    assertEquals(options[0].type, 'minor');
    assertEquals(options[0].selected, true);
    assertEquals(options[0].disabled, false);

    // Should include prerelease options (alpha, beta, rc) for stable versions
    const hasAlpha = options.some((o) => o.label === 'alpha');
    const hasBeta = options.some((o) => o.label === 'beta');
    const hasRc = options.some((o) => o.label === 'rc');
    assertEquals(hasAlpha, true);
    assertEquals(hasBeta, true);
    assertEquals(hasRc, true);
  });

  await t.step('generates options for major bump', () => {
    const bump = makeBump('1.2.3', '2.0.0', 'major');
    const options = generateOptions(bump);

    assertEquals(options[0].version, '2.0.0');
    assertEquals(options[0].type, 'major');
    assertEquals(options[0].selected, true);
  });

  await t.step('generates options for patch bump', () => {
    const bump = makeBump('1.2.3', '1.2.4', 'patch');
    const options = generateOptions(bump);

    assertEquals(options[0].version, '1.2.4');
    assertEquals(options[0].type, 'patch');
    assertEquals(options[0].selected, true);
  });

  await t.step('generates progression options for alpha version', () => {
    const bump = makeBump('1.0.0-alpha.0', '1.0.0-alpha.1', 'patch');
    const options = generateOptions(bump);

    // Should have progression options: beta, rc, stable
    const hasBeta = options.some((o) => o.label === 'beta');
    const hasRc = options.some((o) => o.label === 'rc');
    const hasStable = options.some((o) => o.label === 'stable');
    assertEquals(hasBeta, true);
    assertEquals(hasRc, true);
    assertEquals(hasStable, true);

    // Alpha should not be an option (already there)
    const alphaOption = options.find((o) => o.label === 'alpha');
    assertEquals(alphaOption?.disabled ?? true, true);
  });

  await t.step('generates progression options for beta version', () => {
    const bump = makeBump('1.0.0-beta.0', '1.0.0-beta.1', 'patch');
    const options = generateOptions(bump);

    // Should have rc and stable enabled
    const hasRc = options.some((o) => o.label === 'rc' && !o.disabled);
    const hasStable = options.some((o) => o.label === 'stable' && !o.disabled);
    assertEquals(hasRc, true);
    assertEquals(hasStable, true);

    // Alpha should be disabled (past stage)
    const alphaOption = options.find((o) => o.label === 'alpha');
    assertEquals(alphaOption?.disabled, true);
  });
});

Deno.test('generateOptionsBlock', async (t) => {
  await t.step('generates block with selected option as current', () => {
    const options: VersionOption[] = [
      { version: '1.1.0', type: 'minor', label: 'minor', selected: true, disabled: false },
      {
        version: '1.1.0-alpha.0',
        type: 'transition',
        label: 'alpha',
        selected: false,
        disabled: false,
      },
      {
        version: '1.1.0-beta.0',
        type: 'transition',
        label: 'beta',
        selected: false,
        disabled: false,
      },
    ];
    const block = generateOptionsBlock(options);

    assertEquals(block.includes('<!-- pls:options -->'), true);
    assertEquals(block.includes('<!-- pls:options:end -->'), true);
    assertEquals(block.includes('**Current: 1.1.0** (minor)'), true);
    assertEquals(block.includes('- [ ] 1.1.0-alpha.0 (alpha)'), true);
    assertEquals(block.includes('- [ ] 1.1.0-beta.0 (beta)'), true);
  });

  await t.step('shows disabled options with strikethrough', () => {
    const options: VersionOption[] = [
      { version: '1.0.0-beta.1', type: 'patch', label: 'patch', selected: true, disabled: false },
      {
        version: '1.0.0-alpha.0',
        type: 'transition',
        label: 'alpha',
        selected: false,
        disabled: true,
        disabledReason: 'already past alpha',
      },
    ];
    const block = generateOptionsBlock(options);

    assertEquals(block.includes('~~1.0.0-alpha.0~~'), true);
    assertEquals(block.includes(':disabled:'), true);
  });
});

Deno.test('parseOptionsBlock', async (t) => {
  await t.step('parses current selection', () => {
    const body = `Some text
<!-- pls:options -->
**Current: 1.1.0** (minor) <!-- pls:v:1.1.0:minor:current -->

Switch to:
- [ ] 1.1.0-alpha.0 (alpha) <!-- pls:v:1.1.0-alpha.0:transition -->
<!-- pls:options:end -->
More text`;

    const result = parseOptionsBlock(body);
    assertEquals(result !== null, true);
    assertEquals(result!.selected?.version, '1.1.0');
    assertEquals(result!.options.length >= 1, true);
  });

  await t.step('detects checked alternative selection', () => {
    const body = `<!-- pls:options -->
**Current: 1.1.0** (minor) <!-- pls:v:1.1.0:minor:current -->

Switch to:
- [x] 2.0.0 (major) <!-- pls:v:2.0.0:major -->
- [ ] 1.0.1 (patch) <!-- pls:v:1.0.1:patch -->
<!-- pls:options:end -->`;

    const result = parseOptionsBlock(body);
    assertEquals(result !== null, true);
    assertEquals(result!.selected?.version, '2.0.0');
  });

  await t.step('returns null for missing block', () => {
    const body = 'No options block here';
    assertEquals(parseOptionsBlock(body), null);
  });

  await t.step('handles multiple checked boxes (takes first)', () => {
    const body = `<!-- pls:options -->
**Current: 1.1.0** (minor) <!-- pls:v:1.1.0:minor:current -->

Switch to:
- [x] 2.0.0 (major) <!-- pls:v:2.0.0:major -->
- [x] 1.0.1 (patch) <!-- pls:v:1.0.1:patch -->
<!-- pls:options:end -->`;

    const result = parseOptionsBlock(body);
    assertEquals(result!.selected?.version, '2.0.0');
  });

  await t.step('ignores disabled checked options', () => {
    const body = `<!-- pls:options -->
**Current: 1.0.0-beta.1** (patch) <!-- pls:v:1.0.0-beta.1:patch:current -->

Switch to:
- [x] ~~1.0.0-alpha.0~~ (alpha) <!-- pls:v:1.0.0-alpha.0:transition:disabled:already past alpha -->
- [ ] 1.0.0 (stable) <!-- pls:v:1.0.0:transition -->
<!-- pls:options:end -->`;

    const result = parseOptionsBlock(body);
    // Disabled option should not be selected even if checked
    assertEquals(result!.selected?.version, '1.0.0-beta.1');
  });
});

Deno.test('getSelectedVersion', async (t) => {
  await t.step('returns selected checkbox version', () => {
    const body = `<!-- pls:options -->
**Current: 1.1.0** (minor) <!-- pls:v:1.1.0:minor:current -->

Switch to:
- [x] 2.0.0 (major) <!-- pls:v:2.0.0:major -->
<!-- pls:options:end -->`;

    assertEquals(getSelectedVersion(body), '2.0.0');
  });

  await t.step('returns current version when no checkbox checked', () => {
    const body = `<!-- pls:options -->
**Current: 1.1.0** (minor) <!-- pls:v:1.1.0:minor:current -->

Switch to:
- [ ] 2.0.0 (major) <!-- pls:v:2.0.0:major -->
<!-- pls:options:end -->`;

    assertEquals(getSelectedVersion(body), '1.1.0');
  });

  await t.step('returns null for no block', () => {
    assertEquals(getSelectedVersion('No block'), null);
  });
});

Deno.test('generatePRBody', async (t) => {
  await t.step('generates full PR body', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [makeCommit('feat', 'add feature')],
    };
    const body = generatePRBody(bump, format);

    assertEquals(body.includes('## Release 1.1.0'), true);
    assertEquals(body.includes('<!-- pls:options -->'), true);
    assertEquals(body.includes('**Current: 1.1.0**'), true);
    assertEquals(body.includes('### Features\n\n- add feature (abc123)'), true);
    assertEquals(body.includes('Version Selection'), true);
  });

  await t.step('includes all expected sections', () => {
    const bump = makeBump('2.0.0', '2.1.0', 'minor');
    const body = generatePRBody(bump, format);

    assertEquals(body.includes('automatically created by pls'), true);
    assertEquals(body.includes('Merging this PR'), true);
    assertEquals(body.includes('<details>'), true);
  });

  await t.step('lists the CHANGELOG.md entry, each change with its commit reference', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [
        { ...makeCommit('feat', 'add export'), rev: 'r1', body: 'Why.\n\nCo-authored-by: B <b@x>' },
        { ...makeCommit('fix', 'keep the status'), rev: 'r2' },
      ],
    };
    const body = generatePRBody(bump, { ...format, commitReference: (rev) => `commit:${rev}` });
    assertStringIncludes(
      body,
      '### Features\n\n- add export (commit:r1)\n\n### Bug Fixes\n\n- keep the status (commit:r2)',
    );
    assertEquals(body.includes('Why.'), false);
    assertEquals(body.includes('Co-authored-by'), false);
    assertEquals(body.includes('<details><summary>Details'), false);
  });

  await t.step('stays within the host limit, listing whole entries and linking to the rest', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: Array.from(
        { length: 1200 },
        (_, i) => ({
          ...makeCommit('feat', `add capability ${i} ${'x'.repeat(50)}`),
          rev: `r${i}`,
        }),
      ),
    };
    const body = generatePRBody(bump, format, null, 'rel');

    assertEquals(body.length <= format.maxLength - 256, true);
    assertEquals(getSelectedVersion(body), '1.1.0');
    const shown = body.split('\n').filter((line) => line.startsWith('- add capability')).length;
    assertStringIncludes(
      body,
      `_The list stops here: a longer pull request description is not accepted. ${1200 - shown} ` +
        'more changes; all 1200 are in ' +
        '[CHANGELOG.md in this pull request](https://host.test/blob/rel/CHANGELOG.md)._ ' +
        '<!-- pls:changelog:rel -->',
    );
    // Whole entries, in order: the last one shown is complete and the next is absent.
    assertStringIncludes(
      body,
      `- add capability ${shown - 1} ${'x'.repeat(50)} (r${shown - 1})\n\n_`,
    );
    assertEquals(body.includes(`add capability ${shown} `), false);
  });

  await t.step('leaves out a section none of whose entries fit', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [
        { ...makeCommit('feat', 'a'.repeat(40)), rev: 'r1' },
        { ...makeCommit('fix', 'b'.repeat(400)), rev: 'r2' },
      ],
    };
    const frame = generatePRBody({ ...bump, commits: [] }, format).length;
    const tight = { ...format, maxLength: frame + 256 + 340 };
    const body = generatePRBody(bump, tight, null, 'rel');

    assertStringIncludes(body, `### Features\n\n- ${'a'.repeat(40)} (r1)\n\n_The list stops here`);
    assertEquals(body.includes('### Bug Fixes'), false);
    assertStringIncludes(body, '1 more change; all 2 are in');
  });

  await t.step('names CHANGELOG.md without a link when there is no release commit yet', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [{ ...makeCommit('feat', 'a'.repeat(400)), rev: 'r1' }],
    };
    const frame = generatePRBody({ ...bump, commits: [] }, format).length;
    const body = generatePRBody(bump, { ...format, maxLength: frame + 256 + 200 });

    assertStringIncludes(body, '1 more change; all 1 are in CHANGELOG.md in this pull request._');
    assertEquals(body.includes('pls:changelog'), false);
  });

  await t.step('shows the BREAKING CHANGE description of a breaking entry', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '2.0.0',
      type: 'major',
      commits: [{
        ...makeCommit('fix', 'refuse a taken tag'),
        rev: 'r1',
        breaking: true,
        breakingNotes: ['`pls release` fails when the tag exists.'],
      }],
    };
    assertStringIncludes(
      generatePRBody(bump, format),
      '- refuse a taken tag (r1)\n\n  `pls release` fails when the tag exists.',
    );
  });

  await t.step('has no note when every commit has a type', () => {
    const body = generatePRBody(makeBump('1.0.0', '1.1.0', 'minor'), format);
    assertEquals(body.includes('[!NOTE]'), false);
  });

  await t.step('says above the changelog that commits without a type count as patch', () => {
    const bump: VersionBump = {
      from: '0.2.1',
      to: '0.2.2',
      type: 'patch',
      commits: [
        makeCommit('fix', 'keep the status code'),
        makeCommit(null, 'Core: a handler may fall off the end'),
        makeCommit(null, 'Response headers: declared, typed and checked'),
      ],
    };
    const body = generatePRBody(bump, format);
    const note = body.indexOf(
      '> [!NOTE]\n> 2 commits do not start with a Conventional Commits type',
    );
    assertEquals(note > 0, true);
    assertEquals(note < body.indexOf('### Bug Fixes'), true);
    assertStringIncludes(
      body,
      'counts them as a patch change. They are listed under "Other Changes".',
    );
    assertStringIncludes(body, 'pick the version under Version Selection.');
  });

  await t.step('words the note for a single commit without a type', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.0.1',
      type: 'patch',
      commits: [makeCommit(null, 'Update the readme')],
    };
    assertStringIncludes(
      untypedCommitsNote(bump),
      'counts it as a patch change. It is listed under "Other Changes". If it adds a feature',
    );
  });
});

Deno.test('updatePRBody', async (t) => {
  await t.step('points the changelog link at the commit that replaces the release', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: Array.from(
        { length: 1200 },
        (_, i) => ({ ...makeCommit('feat', `add ${i} ${'x'.repeat(50)}`), rev: `r${i}` }),
      ),
    };
    const body = generatePRBody(bump, format, null, 'old-rev').replace(
      '- [ ] 2.0.0 ',
      '- [x] 2.0.0 ',
    );

    const synced = updatePRBody(body, '2.0.0', { format, rev: 'new-rev' });

    assertStringIncludes(
      synced,
      '(https://host.test/blob/new-rev/CHANGELOG.md)._ <!-- pls:changelog:new-rev -->',
    );
    assertEquals(synced.includes('old-rev'), false);
    assertEquals(synced.length <= format.maxLength, true);
    assertEquals(getUserOverride(synced), '2.0.0');
  });

  await t.step('updates options block with new selection', () => {
    const originalBody = `## Release 1.1.0

Some intro text.

<details>
<summary>Version Selection</summary>

<!-- pls:options -->
**Current: 1.1.0** (minor) <!-- pls:v:1.1.0:minor:current -->

Switch to:
- [ ] 2.0.0 (major) <!-- pls:v:2.0.0:major -->
- [ ] 1.0.1 (patch) <!-- pls:v:1.0.1:patch -->
<!-- pls:options:end -->

</details>

### Changes
- Something`;

    const newBody = updatePRBody(originalBody, '2.0.0');

    // Should now show 2.0.0 as current
    assertEquals(newBody.includes('**Current: 2.0.0**'), true);
    // Title should be updated
    assertEquals(newBody.includes('## Release 2.0.0'), true);
  });

  await t.step('preserves content outside options block', () => {
    const originalBody = `## Release 1.1.0

Intro text here.

<!-- pls:options -->
**Current: 1.1.0** (minor) <!-- pls:v:1.1.0:minor:current -->

Switch to:
- [ ] 2.0.0 (major) <!-- pls:v:2.0.0:major -->
<!-- pls:options:end -->

### Changes
Footer text here.`;

    const newBody = updatePRBody(originalBody, '2.0.0');

    assertEquals(newBody.includes('Intro text here'), true);
    assertEquals(newBody.includes('Footer text here'), true);
    assertEquals(newBody.includes('### Changes'), true);
  });

  await t.step('returns original body if no options block', () => {
    const originalBody = 'No options block here';
    const newBody = updatePRBody(originalBody, '2.0.0');
    assertEquals(newBody, originalBody);
  });
});

Deno.test('generateBootstrapPRBody', async (t) => {
  await t.step('generates bootstrap PR body with version and manifest', () => {
    const body = generateBootstrapPRBody('1.2.3', 'deno.json');

    assertEquals(body.includes('## Initialize pls'), true);
    assertEquals(body.includes('`.pls/versions.json`'), true);
    assertEquals(body.includes('`1.2.3`'), true);
    assertEquals(body.includes('`deno.json`'), true);
    assertEquals(body.includes('Future releases will work automatically'), true);
  });

  await t.step('works with package.json manifest', () => {
    const body = generateBootstrapPRBody('2.0.0', 'package.json');

    assertEquals(body.includes('`2.0.0`'), true);
    assertEquals(body.includes('`package.json`'), true);
  });

  await t.step('does not include version selection UI', () => {
    const body = generateBootstrapPRBody('1.0.0', 'deno.json');

    assertEquals(body.includes('<!-- pls:options -->'), false);
    assertEquals(body.includes('Switch to:'), false);
  });
});

Deno.test('generateOptions offers the other bump types', async (t) => {
  const versions = (bump: VersionBump, selected?: string) =>
    generateOptions(bump, selected).filter((o) => !o.disabled).map((o) =>
      `${o.version} ${o.label}`
    );

  await t.step('minor calculated: major and patch are offered', () => {
    assertEquals(versions(makeBump('1.0.0', '1.1.0', 'minor')), [
      '1.1.0 minor',
      '1.1.0-alpha.0 alpha',
      '1.1.0-beta.0 beta',
      '1.1.0-rc.0 rc',
      '2.0.0 major',
      '1.0.1 patch',
    ]);
  });

  await t.step('major calculated: minor and patch are offered', () => {
    assertEquals(versions(makeBump('1.2.3', '2.0.0', 'major')), [
      '2.0.0 major',
      '2.0.0-alpha.0 alpha',
      '2.0.0-beta.0 beta',
      '2.0.0-rc.0 rc',
      '1.3.0 minor',
      '1.2.4 patch',
    ]);
  });

  await t.step('before 1.0 the major step is the stable 1.0.0', () => {
    assertEquals(versions(makeBump('0.3.0', '0.4.0', 'minor')), [
      '0.4.0 minor',
      '0.4.0-alpha.0 alpha',
      '0.4.0-beta.0 beta',
      '0.4.0-rc.0 rc',
      '1.0.0 stable',
      '0.3.1 patch',
    ]);
  });

  await t.step('exactly one option is selected, the calculated one by default', () => {
    const options = generateOptions(makeBump('1.0.0', '1.1.0', 'minor'));
    assertEquals(options.filter((o) => o.selected).map((o) => o.version), ['1.1.0']);
  });

  await t.step('a chosen version is selected and the calculated one stays on offer', () => {
    const options = generateOptions(makeBump('1.0.0', '1.1.0', 'minor'), '2.0.0');
    assertEquals(options.filter((o) => o.selected).map((o) => o.version), ['2.0.0']);
    assertEquals(options.some((o) => o.version === '1.1.0' && !o.selected), true);
  });

  await t.step('a chosen version outside the list is added so it can be shown', () => {
    const options = generateOptions(makeBump('1.0.0', '1.1.0', 'minor'), '2.0.0-beta.0');
    const selected = options.filter((o) => o.selected);
    assertEquals(selected.map((o) => `${o.version} ${o.label} ${o.type}`), [
      '2.0.0-beta.0 beta transition',
    ]);
  });
});

Deno.test('a chosen version is marked in the PR body', async (t) => {
  const bump = makeBump('1.0.0', '1.1.0', 'minor');

  await t.step('a calculated current version is not an override', () => {
    const body = generatePRBody(bump, format);
    assertEquals(body.includes(':current:chosen'), false);
    assertEquals(getUserOverride(body), null);
    assertEquals(parseOptionsBlock(body)?.chosen, false);
  });

  await t.step('a ticked checkbox is an override', () => {
    const body = generatePRBody(bump, format).replace('- [ ] 2.0.0 ', '- [x] 2.0.0 ');
    assertEquals(getUserOverride(body), '2.0.0');
  });

  await t.step('after a sync the chosen version is current, and still an override', () => {
    const ticked = generatePRBody(bump, format).replace(
      '- [ ] 1.1.0-beta.0 ',
      '- [x] 1.1.0-beta.0 ',
    );
    const synced = updatePRBody(ticked, '1.1.0-beta.0');

    assertEquals(synced.includes('[x]'), false);
    assertEquals(synced.includes('## Release 1.1.0-beta.0'), true);
    assertEquals(synced.includes('<!-- pls:v:1.1.0-beta.0:transition:current:chosen -->'), true);
    assertEquals(getSelectedVersion(synced), '1.1.0-beta.0');
    assertEquals(getUserOverride(synced), '1.1.0-beta.0');
    // The calculated version is still there to go back to.
    assertEquals(synced.includes('- [ ] 1.1.0 (minor)'), true);
  });

  await t.step('generatePRBody with a chosen version shows it as current', () => {
    const body = generatePRBody(bump, format, '2.0.0');
    assertEquals(body.includes('## Release 2.0.0'), true);
    assertEquals(body.includes('**Current: 2.0.0** (major)'), true);
    assertEquals(getUserOverride(body), '2.0.0');
    // Re-parsing and re-rendering keeps the labels as they were.
    assertEquals(updatePRBody(body, '2.0.0').includes('**Current: 2.0.0** (major)'), true);
  });

  await t.step('a ticked disabled option is not an override', () => {
    const body = generatePRBody(makeBump('1.0.0-beta.0', '1.0.0-beta.1', 'patch'), format)
      .replace('- [ ] ~~1.0.0-alpha.0~~', '- [x] ~~1.0.0-alpha.0~~');
    assertEquals(getUserOverride(body), null);
  });
});
