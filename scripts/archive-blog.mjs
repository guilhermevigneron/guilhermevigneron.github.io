import { loadBlogPosts } from './generate-blog.mjs';
import { readJson } from './lib/io.mjs';
import { isEntrypoint, ROOT, resolveRootPaths } from './lib/paths.mjs';
import { getSiteEndpoints } from './lib/site-config.mjs';

export function buildWaybackSaveUrl(targetUrl) {
  return `https://web.archive.org/save/${targetUrl}`;
}

export async function archiveBlogPosts({
  rootDir = ROOT,
  resume: resumeArg = null,
  fetchImpl = fetch,
  timeoutMs = 15000,
  accessKey = process.env.WAYBACK_ACCESS_KEY || '',
  secretKey = process.env.WAYBACK_SECRET_KEY || '',
} = {}) {
  const paths = resolveRootPaths(rootDir);
  const resume = resumeArg || readJson(paths.resumePath);
  const endpoints = getSiteEndpoints(resume);
  const posts = loadBlogPosts(rootDir);

  const results = [];
  const headers = {
    'User-Agent': `guilhermevigneron.dev-archiver/1.0 (+${endpoints.baseUrl})`,
  };
  if (accessKey && secretKey) {
    headers.Authorization = `LOW ${accessKey}:${secretKey}`;
  }

  for (const post of posts) {
    const postUrl = `${endpoints.baseUrl}${endpoints.blogPath}${post.slug}/`;
    const saveUrl = buildWaybackSaveUrl(postUrl);
    try {
      const response = await fetchImpl(saveUrl, {
        method: 'GET',
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const contentLocation = response.headers?.get?.('content-location') || '';
      const ok = response.ok;
      results.push({
        slug: post.slug,
        postUrl,
        status: response.status,
        ok,
        snapshotUrl: contentLocation ? `https://web.archive.org${contentLocation}` : null,
      });
    } catch (err) {
      results.push({
        slug: post.slug,
        postUrl,
        status: 0,
        ok: false,
        snapshotUrl: null,
        error: err.message,
      });
    }
  }

  return results;
}

if (isEntrypoint(import.meta.url)) {
  const strict = process.argv.includes('--strict');
  const results = await archiveBlogPosts();
  for (const item of results) {
    if (item.ok) {
      const detail = item.snapshotUrl ? ` -> ${item.snapshotUrl}` : '';
      console.log(`ARCHIVED ${item.postUrl} (HTTP ${item.status})${detail}`);
    } else {
      const reason = item.error || `HTTP ${item.status}`;
      console.warn(`WARN Wayback archive skipped for ${item.postUrl}: ${reason}`);
    }
  }
  if (strict && results.some((r) => !r.ok)) {
    process.exit(1);
  }
}
