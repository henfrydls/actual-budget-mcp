import { describe, it, expect } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

/**
 * What a release publishes, and in which order. GitHub runs these files and
 * nothing here does, so a mistake in them shows up during a release.
 */
interface Step {
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, string>;
}
interface Job {
  needs?: string | string[];
  permissions?: Record<string, string>;
  steps: Step[];
}
const jobsOf = (file: string) =>
  (parse(readFileSync(`.github/workflows/${file}`, 'utf8')) as { jobs: Record<string, Job> }).jobs;

describe('the Desktop Extension of a release', () => {
  const jobs = jobsOf('publish.yml');
  const jobThat = (text: string) => {
    const found = Object.entries(jobs).filter(([, job]) =>
      job.steps.some((step) => (step.run ?? '').includes(text)),
    );
    expect(found, `jobs that run ${text}`).toHaveLength(1);
    return { name: found[0][0], ...found[0][1], needs: [found[0][1].needs ?? []].flat() };
  };

  it('is built before npm has the version', () => {
    expect(jobThat('npm publish').needs).toContain(jobThat('build-mcpb.sh').name);
  });

  it('is attached by a job that can be run again alone', () => {
    const attach = jobThat('gh release upload');
    expect(attach.needs).toContain(jobThat('npm publish').name);
    expect(attach.steps.some((step) => /npm publish|build-mcpb/.test(step.run ?? ''))).toBe(false);
  });

  it('is the one that was built', () => {
    const using = (job: Job, action: string) =>
      job.steps.find((step) => step.uses?.startsWith(action))?.with?.name;
    const kept = using(jobThat('build-mcpb.sh'), 'actions/upload-artifact@');
    expect(kept).toBeDefined();
    expect(using(jobThat('gh release upload'), 'actions/download-artifact@')).toBe(kept);
  });

  it('does not need the job that publishes to be able to write here', () => {
    expect(jobThat('npm publish').permissions?.contents).toBe('read');
  });
});

describe.skipIf(process.platform === 'win32')('the latest tag of the image', () => {
  const steps = jobsOf('docker.yml').tag.steps;
  const decide = steps.find((step) => step.run?.includes('latest='));

  /** Runs the step as GitHub does, with a `gh` that answers with these tags. */
  function latest(tag: string, published: string[], prerelease = false, ghFails = false) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'latest-tag-'));
    try {
      const gh = path.join(dir, 'gh');
      const answer = published.map((one) => `echo ${one}`).join('\n');
      writeFileSync(gh, `#!/usr/bin/env bash\n${ghFails ? 'exit 1' : answer}\n`);
      chmodSync(gh, 0o755);
      const output = path.join(dir, 'output');
      execFileSync('bash', ['-e', '-c', decide?.run ?? 'exit 1'], {
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          TAG: tag,
          PRERELEASE: String(prerelease),
          GITHUB_REPOSITORY: 'someone/something',
          GITHUB_OUTPUT: output,
        },
        stdio: 'ignore',
      });
      return readFileSync(output, 'utf8').trim();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('goes to the newest version', () => {
    expect(latest('v0.15.0', ['v0.15.0', 'v0.14.2', 'v0.9.2'])).toBe('latest=true');
    expect(latest('v0.10.0', ['v0.10.0', 'v0.9.2'])).toBe('latest=true');
    // The list can be a moment behind the release that started this.
    expect(latest('v0.15.0', ['v0.14.2'])).toBe('latest=true');
  });

  it('stays where it is for a prerelease or an older line', () => {
    expect(latest('v0.13.1', ['v0.14.2', 'v0.13.1', 'v0.13.0'])).toBe('latest=false');
    expect(latest('v0.15.0-beta.1', ['v0.14.2'], true)).toBe('latest=false');
    // Published without ticking the box.
    expect(latest('v0.15.0-beta.1', ['v0.15.0-beta.1', 'v0.14.2'])).toBe('latest=false');
  });

  it('is not guessed when the releases cannot be listed', () => {
    expect(() => latest('v0.15.0', [], false, true)).toThrow();
  });

  it('is given only by that answer', () => {
    const tags = steps.find((step) => step.uses?.startsWith('docker/metadata-action@'));
    expect(tags?.with?.tags).toContain(
      'type=raw,value=latest,enable=${{ steps.newest.outputs.latest }}',
    );
    expect(tags?.with?.flavor).toBe('latest=false');
    const publish = steps.find((step) => step.run?.includes('imagetools create'));
    expect(publish?.run).not.toContain(':latest');
  });
});
