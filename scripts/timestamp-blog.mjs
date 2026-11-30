import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from './lib/markdown.mjs';
import { inspectPostTimestamp } from './lib/opentimestamps.mjs';
import { isEntrypoint, ROOT } from './lib/paths.mjs';

function defaultExecOts(args) {
  execFileSync('ots', args, { stdio: 'inherit' });
}

export function timestampBlogPosts({ rootDir = ROOT, execOts = defaultExecOts } = {}) {
  const blogDir = path.join(rootDir, 'content', 'blog');
  const summary = {
    stamped: [],
    upgraded: [],
    stillPending: [],
    alreadyConfirmed: [],
  };

  if (!fs.existsSync(blogDir)) {
    return summary;
  }

  const files = fs
    .readdirSync(blogDir)
    .filter((file) => file.endsWith('.md'))
    .sort();

  for (const file of files) {
    const mdPath = path.join(blogDir, file);
    const mdBuffer = fs.readFileSync(mdPath);
    const { data } = parseFrontmatter(mdBuffer.toString('utf8'));
    if (data.draft === true) continue;

    const otsPath = `${mdPath}.ots`;
    const otsBuffer = fs.existsSync(otsPath) ? fs.readFileSync(otsPath) : null;
    const before = inspectPostTimestamp(mdBuffer, otsBuffer);

    if (!before.hasProof) {
      if (fs.existsSync(otsPath)) {
        fs.rmSync(otsPath, { force: true });
      }
      execOts(['stamp', mdPath]);
      summary.stamped.push(file);
      continue;
    }

    if (before.status === 'pending') {
      execOts(['upgrade', otsPath]);
      const backupPath = `${otsPath}.bak`;
      if (fs.existsSync(backupPath)) {
        fs.rmSync(backupPath, { force: true });
      }
      const afterBuffer = fs.existsSync(otsPath) ? fs.readFileSync(otsPath) : null;
      const after = inspectPostTimestamp(mdBuffer, afterBuffer);
      if (after.hasProof && after.status === 'confirmed') {
        summary.upgraded.push(file);
      } else {
        summary.stillPending.push(file);
      }
      continue;
    }

    summary.alreadyConfirmed.push(file);
  }

  return summary;
}

if (isEntrypoint(import.meta.url)) {
  const result = timestampBlogPosts();
  console.log(
    `OpenTimestamps summary: ${result.stamped.length} stamped, ${result.upgraded.length} upgraded, ${result.stillPending.length} pending, ${result.alreadyConfirmed.length} confirmed.`
  );
}
