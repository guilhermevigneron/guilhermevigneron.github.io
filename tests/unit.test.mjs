import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import zlib from 'node:zlib';
import * as esbuild from 'esbuild';
import { HtmlValidate } from 'html-validate';
import { archiveBlogPosts, buildWaybackSaveUrl } from '../scripts/archive-blog.mjs';
import {
  attachRouteInterceptor,
  BUDGETS,
  brotliSize,
  evaluateAssetBudgets,
  evaluateVitalsBudgets,
  fileSize,
  measureOverflowAtWidths,
  readAssetManifest,
  resolveAvatarPath,
  verifyQualityReportArtifacts,
  waitForFontsReady,
} from '../scripts/check-performance.mjs';
import { buildArchitecturePage } from '../scripts/generate-architecture.mjs';
import { buildBlogPages, loadBlogPosts } from '../scripts/generate-blog.mjs';
import { buildQualityPage, evaluateQualityGates } from '../scripts/generate-quality-report.mjs';
import { evaluateAiReadiness, GOLDEN_RECRUITER_QUERIES } from '../scripts/lib/ai-evals.mjs';
import {
  startStaticServer as browserStartStaticServer,
  stopStaticServer as browserStopStaticServer,
  closeBrowserSafely,
  enforceLocalRouting,
  findBrowserExecutable,
  registerCleanupSignals,
  withStaticServer,
} from '../scripts/lib/browser.mjs';
import {
  classifyFailureCluster,
  evaluateFlakyTriage,
  GOLDEN_TRIAGE_RUNS,
  normalizeFailureSignature,
} from '../scripts/lib/flaky-triage.mjs';
import {
  escapeHtml,
  renderOriginTrialMeta,
  rewriteAssetRefs,
  sanitizeHref,
} from '../scripts/lib/html.mjs';
import {
  getCombinedSizeBytes,
  getFileSizeBytes,
  normalizeBaseUrl,
  readJsonIfExists,
  resolveBuildTimestampMs,
  resolveBuildYear,
  runCommandAsync,
  toPathname,
  writeReportJson,
} from '../scripts/lib/io.mjs';
import { estimateReadingTime, parseFrontmatter, renderMarkdown } from '../scripts/lib/markdown.mjs';
import {
  inspectPostTimestamp,
  OTS_HEADER_MAGIC,
  parseOtsProof,
  sha256Hex,
} from '../scripts/lib/opentimestamps.mjs';
import { ROOT } from '../scripts/lib/paths.mjs';
import {
  countPdfPages,
  inspectPdfBuffer,
  normalizePdfTimestamps,
  validatePdfBuffer,
} from '../scripts/lib/pdf.mjs';
import { normalizePng } from '../scripts/lib/png.mjs';
import {
  buildCommandMenuConfig,
  buildResumeEvidence,
  getRepoUrl,
  getSiteEndpoints,
} from '../scripts/lib/site-config.mjs';
import {
  EXPECTED_WEBMCP_TOOLS,
  evaluateWebmcpReadiness,
  MAX_WEBMCP_JS_BYTES,
  toCompactSiteConfig,
} from '../scripts/lib/webmcp-evals.mjs';
import { minifyCssFiles, minifyJsFiles } from '../scripts/minify-assets.mjs';
import { minifyHtml } from '../scripts/minify-html.mjs';
import {
  COVERAGE_THRESHOLDS,
  evaluateCoverageThresholds,
  parseNodeCoverageReport,
} from '../scripts/run-gate.mjs';
import { validateHtmlFiles } from '../scripts/run-html-validate.mjs';
import { createStaticServer, startStaticServer, stopStaticServer } from '../scripts/serve.mjs';
import {
  build404Html,
  buildCvContentHtml,
  buildIndexHtml,
  buildIndexMeta,
  buildJsonLd,
  buildLlmsTxt,
  buildRobotsTxt,
  buildSitemapXml,
  buildSiteWebmanifest,
  buildVCard,
  computeYearsOfExperience,
  syncAllFromResume,
  syncSecurityTxt,
} from '../scripts/sync-resume.mjs';
import { resolveBrowser } from '../scripts/test-e2e.mjs';
import { timestampBlogPosts } from '../scripts/timestamp-blog.mjs';
import {
  stripNonContentBlocks,
  validateAllFromRoot,
  validateResumeSchema,
  validateSyncState,
} from '../scripts/validate-sync.mjs';
import {
  matchResumeEvidence,
  parseLlmsEvidence,
  scoreEvidenceItem,
  tokenizeSearch,
} from '../src/js/resume-search.mjs';
import {
  createWebMcpTools,
  RESUME_SECTIONS,
  registerWebMcpTools,
  serializeSizeBytes,
  THEME_MODES,
  WEBMCP_TOOL_NAMES,
} from '../src/js/webmcp-tools.mjs';

const resume = JSON.parse(fs.readFileSync(path.join(ROOT, 'resume.json'), 'utf8'));

function withTempDir(prefix, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(prefix, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function makeMockPdf({
  header = '%PDF-1.7',
  dict = '<< /Type /Pages /Count 1 >>',
  extra = '/StructTreeRoot',
  totalBytes = 6000,
} = {}) {
  const body = `${header}\n1 0 obj\n${dict}\nendobj\n${extra}\n`;
  const padLen = Math.max(0, totalBytes - Buffer.byteLength(body, 'latin1'));
  return Buffer.from(`${body}${' '.repeat(padLen)}`, 'latin1');
}

function makeValidAssetSizes() {
  return {
    screenCssBytes: 8000,
    subpageCssBytes: 4000,
    printCssBytes: 2000,
    themeInitJsBytes: 400,
    themeJsBytes: 1200,
    commandMenuJsBytes: 1000,
    commandMenuPanelJsBytes: 8000,
    monoFontBytes: 12000,
    pixelFontBytes: 12000,
    indexHtmlBytes: 20000,
    notFoundHtmlBytes: 6000,
    avatarJpgBytes: 5000,
    avatarAvif224Bytes: 2500,
  };
}

function makeValidRepoInputs(overrides = {}) {
  return {
    resume: structuredClone(resume),
    indexHtml: fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'),
    notFoundHtml: fs.readFileSync(path.join(ROOT, '404.html'), 'utf8'),
    llmsTxt: fs.readFileSync(path.join(ROOT, 'llms.txt'), 'utf8'),
    webmanifest: JSON.parse(fs.readFileSync(path.join(ROOT, 'site.webmanifest'), 'utf8')),
    sitemapXml: fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8'),
    robotsTxt: fs.readFileSync(path.join(ROOT, 'robots.txt'), 'utf8'),
    securityTxt: fs.readFileSync(path.join(ROOT, '.well-known', 'security.txt'), 'utf8'),
    commandPanelJs: fs.readFileSync(
      path.join(ROOT, 'assets', 'js', 'command-menu-panel.js'),
      'utf8'
    ),
    contactVcf: buildVCard(resume),
    currentYear: new Date().getUTCFullYear(),
    ...overrides,
  };
}

function copyRepoSyncFiles(tmpDir) {
  for (const file of [
    'resume.json',
    'index.html',
    '404.html',
    'llms.txt',
    'site.webmanifest',
    'sitemap.xml',
    'robots.txt',
  ]) {
    fs.copyFileSync(path.join(ROOT, file), path.join(tmpDir, file));
  }
  fs.mkdirSync(path.join(tmpDir, 'assets', 'js'), { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, 'assets', 'js', 'command-menu-panel.js'),
    path.join(tmpDir, 'assets', 'js', 'command-menu-panel.js')
  );
  fs.mkdirSync(path.join(tmpDir, '.well-known'), { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, '.well-known', 'security.txt'),
    path.join(tmpDir, '.well-known', 'security.txt')
  );
}

function httpRequest(port, reqPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function buildTestPngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.allocUnsafe(4);
  const crcValue = zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0;
  crcBuf.writeUInt32BE(crcValue, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

describe('sync-resume helpers', () => {
  it('computes years of experience from earliest work startDate and handles edge cases', () => {
    assert.equal(computeYearsOfExperience(resume, 2026), 18);
    assert.equal(computeYearsOfExperience({ work: [] }, 2026), null);
    assert.equal(computeYearsOfExperience({}, 2026), null);
    assert.equal(computeYearsOfExperience({ work: [{ startDate: 'invalid' }] }, 2026), null);
    assert.equal(computeYearsOfExperience({ work: [{ startDate: '2028-01' }] }, 2026), 1);
  });

  it('builds a valid RFC 2426 vCard 3.0 payload with 7 ADR fields and escaping', () => {
    const vcf = buildVCard(resume);
    assert.ok(vcf.includes('\r\n'));
    assert.ok(vcf.startsWith('BEGIN:VCARD\r\nVERSION:3.0\r\n'));
    assert.ok(vcf.includes(`FN:${resume.basics.name}\r\n`));
    assert.ok(vcf.includes(`EMAIL;TYPE=INTERNET:${resume.basics.email}\r\n`));
    assert.ok(vcf.includes(`URL:${resume.basics.url}\r\n`));
    assert.ok(vcf.includes('ADR;TYPE=HOME:;;;Austin;TX;;US\r\n'));
    assert.ok(vcf.trimEnd().endsWith('END:VCARD'));

    const customVcf = buildVCard({
      basics: {
        name: 'Ada; Lovelace\\II',
        email: 'ada@example.com',
        url: 'https://example.com',
        label: 'Mathematician, Pioneer\nLead\\1',
        location: { city: 'London, UK', region: 'Greater;London', countryCode: 'GB' },
      },
      work: [{ name: 'Past Co', endDate: '2020-01' }, { name: 'Engine; Labs, Inc.\\2' }],
      meta: { jobTitle: 'Lead, Systems; R&D' },
    });
    assert.ok(customVcf.includes('FN:Ada\\; Lovelace\\\\II\r\n'));
    assert.ok(customVcf.includes('ORG:Engine\\; Labs\\, Inc.\\\\2\r\n'));
    assert.ok(customVcf.includes('TITLE:Lead\\, Systems\\; R&D\r\n'));
    assert.ok(customVcf.includes('ADR;TYPE=HOME:;;;London\\, UK;Greater\\;London;;GB\r\n'));
    assert.ok(customVcf.includes('NOTE:Mathematician\\, Pioneer\\nLead\\\\1\r\n'));

    const minimalVcf = buildVCard({
      basics: { name: 'Ada', email: 'ada@example.com', url: 'https://example.com', label: 'Eng' },
      meta: { jobTitle: 'Engineer' },
    });
    assert.ok(minimalVcf.includes('N:;Ada;;;\r\n'));
    assert.ok(minimalVcf.includes('ORG:\r\n'));
    assert.ok(minimalVcf.includes('ADR;TYPE=HOME:;;;;;;\r\n'));
  });

  it('builds Schema.org @graph JSON-LD with WebSite, ProfilePage, Person, and Articles', () => {
    const ld = buildJsonLd(resume);
    assert.equal(ld['@context'], 'https://schema.org');
    assert.ok(Array.isArray(ld['@graph']));
    const website = ld['@graph'].find((n) => n['@type'] === 'WebSite');
    const profilePage = ld['@graph'].find((n) => n['@type'] === 'ProfilePage');
    const person = ld['@graph'].find((n) => n['@type'] === 'Person');
    assert.ok(website && profilePage && person);
    assert.equal(profilePage.mainEntity['@id'], person['@id']);
    assert.equal(person.name, resume.basics.name);
    assert.equal(person.worksFor.name, resume.work[0].name);
    const schoolNames = person.alumniOf.map((s) => s.name);
    assert.equal(new Set(schoolNames).size, schoolNames.length);
    assert.ok(person.award.includes(resume.awards[0].title));
    assert.ok(Array.isArray(person.knowsLanguage) && person.knowsLanguage.length > 0);

    const noCurrentJob = buildJsonLd({
      ...resume,
      work: [{ name: 'Past Corp', startDate: '2020-01', endDate: '2022-01' }],
      languages: [],
    });
    const noJobPerson = noCurrentJob['@graph'].find((n) => n['@type'] === 'Person');
    assert.equal(noJobPerson.worksFor, undefined);
    assert.equal('knowsLanguage' in noJobPerson, false);
  });

  it('builds llms.txt, robots.txt, sitemap.xml, and syncs security.txt', () => {
    const txt = buildLlmsTxt(resume);
    assert.ok(txt.includes(`# ${resume.basics.name}`));
    assert.ok(txt.includes('## Experience'));
    assert.ok(txt.includes('## Selected Projects'));
    assert.ok(txt.includes('## Languages'));
    assert.ok(txt.includes('## Machine-Readable & Verification Endpoints'));
    assert.ok(txt.includes('/resume.pdf'));
    assert.ok(txt.includes('/contact.vcf'));
    assert.ok(txt.includes('/architecture/'));
    assert.ok(txt.includes('/quality/report.json'));

    const noLangTxt = buildLlmsTxt({
      ...resume,
      languages: [],
      awards: [{ title: 'Award One', awarder: 'Org' }],
    });
    assert.equal(noLangTxt.includes('## Languages'), false);
    assert.ok(noLangTxt.includes('- Award One (Org)'));

    const robots = buildRobotsTxt({ basics: { url: 'https://example.dev/' } });
    assert.equal(robots, 'User-agent: *\nAllow: /\n\nSitemap: https://example.dev/sitemap.xml\n');

    const sitemap = buildSitemapXml({
      ...resume,
      basics: { ...resume.basics, url: 'https://example.dev/' },
      meta: {
        ...resume.meta,
        canonical: 'https://example.dev/',
        resumePdfUrl: 'https://example.dev/resume.pdf',
        resumeJsonUrl: 'https://example.dev/resume.json',
        contactVcfUrl: 'https://example.dev/contact.vcf',
        qualityReportUrl: 'https://example.dev/quality/',
        qualityReportJsonUrl: 'https://example.dev/quality/report.json',
      },
    });
    assert.ok(sitemap.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.ok(sitemap.includes('<loc>https://example.dev/</loc>'));
    assert.ok(sitemap.includes('<loc>https://example.dev/resume.pdf</loc>'));
    assert.ok(sitemap.includes('<loc>https://example.dev/architecture/</loc>'));
    assert.ok(sitemap.includes('<loc>https://example.dev/quality/</loc>'));
    assert.ok(!sitemap.includes('/contact.vcf'));
    assert.ok(!sitemap.includes('/quality/report.json'));

    const secOut = syncSecurityTxt(
      'Contact: mailto:old@example.com\nExpires: 2027-01-01T00:00:00.000Z\nCanonical: https://old.example/.well-known/security.txt\n',
      resume
    );
    assert.ok(secOut.includes(`Contact: mailto:${resume.basics.email}`));
    assert.ok(secOut.includes(`Canonical: ${resume.basics.url}/.well-known/security.txt`));

    const panelCfg = buildCommandMenuConfig(resume);
    assert.equal(panelCfg.email, resume.basics.email);
    assert.equal(
      panelCfg.sections.some((s) => s.id === 'languages'),
      true
    );

    const panelCfgNoLang = buildCommandMenuConfig({ ...resume, languages: [] });
    assert.equal(
      panelCfgNoLang.sections.some((s) => s.id === 'languages'),
      false
    );
  });

  it('builds escaped SEO metadata tags in buildIndexMeta', () => {
    const custom = structuredClone(resume);
    custom.basics.name = 'Alice "The <Bold> & Wise" Smith';
    custom.meta.pageTitle = 'Alice & Co <Title> "Quote"';
    custom.meta.metaDescription = 'Summary with <tag> & "quotes"';
    const metaHtml = buildIndexMeta(custom);
    assert.ok(metaHtml.includes('<title>Alice &amp; Co &lt;Title&gt; &quot;Quote&quot;</title>'));
    assert.ok(metaHtml.includes('content="Summary with &lt;tag&gt; &amp; &quot;quotes&quot;"'));
    assert.ok(metaHtml.includes('property="profile:first_name" content="Alice"'));
    assert.ok(!metaHtml.includes('<tag>'));
  });

  it('renders CV HTML safely without .tag-sep spans and respects showInPrint and escaping', () => {
    const canonicalHtml = buildCvContentHtml({
      ...resume,
      basics: {
        ...resume.basics,
        name: 'Test <script>User</script>',
      },
      awards: [{ title: 'Honor', date: '2025-07-01' }],
      languages: [],
    });
    assert.ok(!canonicalHtml.includes('<script>User</script>'));
    assert.ok(canonicalHtml.includes('Test &lt;script&gt;User&lt;/script&gt;'));
    assert.ok(!canonicalHtml.includes('tag-sep'));
    assert.ok(canonicalHtml.includes('id="about" tabindex="-1"'));
    assert.ok(
      canonicalHtml.includes(
        'id="projects" aria-labelledby="projects-heading" class="cv-section animate-fade-in delay-3 no-print"'
      )
    );
    assert.ok(!canonicalHtml.includes('id="languages"'));

    const mixedProjectsHtml = buildCvContentHtml({
      ...resume,
      basics: {
        ...resume.basics,
        summary: 'Safe & <script>alert(1)</script> "text"',
      },
      projects: [
        {
          name: 'Proj A',
          subtitle: 'Sub A',
          description: 'Desc A',
          url: 'https://example.com/a',
          showInPrint: true,
          links: [{ url: '/quality/', label: 'Quality' }],
          highlights: ['Highlight A'],
          keywords: ['Node'],
        },
        {
          name: 'Proj B',
          subtitle: 'Sub B',
          description: 'Desc B',
          url: 'https://example.com/b',
          showInPrint: false,
        },
      ],
    });
    assert.ok(
      mixedProjectsHtml.includes(
        'Safe &amp; &lt;script&gt;alert(1)&lt;/script&gt; &quot;text&quot;'
      )
    );
    assert.ok(!mixedProjectsHtml.includes('<script>alert(1)</script>'));
    assert.ok(
      !mixedProjectsHtml.includes(
        'id="projects" aria-labelledby="projects-heading" class="cv-section animate-fade-in delay-3 no-print"'
      )
    );
    assert.ok(mixedProjectsHtml.includes('<article class="no-print">'));
    assert.ok(mixedProjectsHtml.includes('href="/quality/" class="inline-link">Quality</a>'));
  });

  it('builds site.webmanifest and 404.html accurately', () => {
    const manifestRaw = buildSiteWebmanifest(resume, {
      short_name: 'Old',
      icons: [{ src: '/assets/icon-192.png' }],
    });
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.name, resume.basics.name);
    assert.equal(manifest.short_name, resume.meta.shortName);
    assert.equal(manifest.description, resume.meta.manifestDescription);
    assert.equal(manifest.icons.length, 1);

    const notFoundHtml = build404Html(
      {
        ...resume,
        basics: { ...resume.basics, label: 'Security & Systems <Lead>' },
      },
      { year: 2026 }
    );
    assert.ok(notFoundHtml.includes('<meta name="robots" content="noindex">'));
    assert.ok(notFoundHtml.includes('Security &amp; Systems &lt;Lead&gt;'));
    assert.ok(notFoundHtml.includes('2026 '));
    assert.ok(notFoundHtml.includes('href="/resume.pdf"'));
    assert.ok(notFoundHtml.includes('href="/quality/"'));
  });

  it('runs syncAllFromResume idempotently in a temp directory', () => {
    withTempDir('sync-resume-test-', (tmpDir) => {
      copyRepoSyncFiles(tmpDir);
      fs.mkdirSync(path.join(tmpDir, 'src', 'templates'), { recursive: true });
      fs.copyFileSync(
        path.join(ROOT, 'src', 'templates', 'index.html'),
        path.join(tmpDir, 'src', 'templates', 'index.html')
      );

      syncAllFromResume(tmpDir);
      const syncedIndex = fs.readFileSync(path.join(tmpDir, 'index.html'), 'utf8');
      const syncedNotFound = fs.readFileSync(path.join(tmpDir, '404.html'), 'utf8');
      syncAllFromResume(tmpDir);
      assert.equal(fs.readFileSync(path.join(tmpDir, 'index.html'), 'utf8'), syncedIndex);
      assert.equal(fs.readFileSync(path.join(tmpDir, '404.html'), 'utf8'), syncedNotFound);

      const mutatedResume = structuredClone(resume);
      mutatedResume.basics.label = 'Principal Architect | Verification Systems';
      mutatedResume.basics.email = 'updated@example.com';
      mutatedResume.languages = [];
      fs.writeFileSync(
        path.join(tmpDir, 'resume.json'),
        JSON.stringify(mutatedResume, null, 2),
        'utf8'
      );
      syncAllFromResume(tmpDir);
      assert.ok(
        fs.readFileSync(path.join(tmpDir, '404.html'), 'utf8').includes(mutatedResume.basics.label)
      );
      assert.ok(
        fs
          .readFileSync(path.join(tmpDir, '.well-known', 'security.txt'), 'utf8')
          .includes('Contact: mailto:updated@example.com')
      );
    });
  });

  it('builds 404.html and index.html directly from resume.json without hardcoded domain drift', () => {
    const custom = {
      ...resume,
      basics: { ...resume.basics, name: 'Test User', url: 'https://custom-portfolio.example' },
      meta: {
        ...resume.meta,
        canonical: 'https://custom-portfolio.example',
        resumePdf: '/cv.pdf',
        resumePdfUrl: 'https://custom-portfolio.example/cv.pdf',
        qualityReportUrl: 'https://custom-portfolio.example/checks/',
      },
    };
    const notFound = build404Html(custom, { year: 2027 });
    assert.ok(notFound.includes('custom-portfolio.example'));
    assert.ok(notFound.includes('href="/cv.pdf"'));
    assert.ok(notFound.includes('href="/checks/"'));
    assert.ok(notFound.includes('href="/llms.txt"'));
    assert.ok(notFound.includes('<meta name="robots" content="noindex">'));
    assert.ok(notFound.includes('&copy; 2027 Test User'));
    assert.ok(!notFound.includes('guilhermevigneron.dev'));

    const index = buildIndexHtml(custom, { rootDir: ROOT, year: 2027 });
    assert.ok(index.includes('href="https://custom-portfolio.example"'));
    assert.ok(index.includes('href="/cv.pdf"'));
    assert.ok(index.includes('&copy; 2027 Test User'));
    assert.ok(!index.includes('_START -->'));
  });
});

describe('validate-sync positive and mutation paths', () => {
  it('validates canonical repository sync state cleanly', () => {
    const checks = validateSyncState(makeValidRepoInputs());
    assert.ok(checks.length >= 4);
    assert.ok(checks.every((c) => c.passed));
  });

  it('strips comments, script, and style blocks without stripping custom tags or regex-bypass fragments', () => {
    const sample =
      '<div>Keep</div>' +
      '<!-- <!-- nested comment -->' +
      '<script type="text/javascript">const x = "</scripture>";</script   >' +
      '<STYLE>body{color:red}</style\n>' +
      '<script-badge>Keep custom tag</script-badge>' +
      '<p>Tail</p>';
    const stripped = stripNonContentBlocks(sample);
    assert.equal(
      stripped,
      '<div>Keep</div><script-badge>Keep custom tag</script-badge><p>Tail</p>'
    );

    assert.equal(stripNonContentBlocks('<p>Ok</p><script>unterminated'), '<p>Ok</p>');
    assert.equal(stripNonContentBlocks('<p>Ok</p><!-- unterminated'), '<p>Ok</p>');
  });

  it('writes sync-validation.json on pass and failure when validateAllFromRoot runs in an isolated workspace', () => {
    withTempDir('validate-sync-root-', (tmpDir) => {
      copyRepoSyncFiles(tmpDir);
      fs.mkdirSync(path.join(tmpDir, '_site'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '_site', 'contact.vcf'), buildVCard(resume), 'utf8');

      const checks = validateAllFromRoot(tmpDir);
      assert.ok(checks.length >= 5);
      const report = JSON.parse(
        fs.readFileSync(path.join(tmpDir, '.ci-reports', 'sync-validation.json'), 'utf8')
      );
      assert.equal(report.passed, true);

      fs.writeFileSync(path.join(tmpDir, 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8');
      assert.throws(() => validateAllFromRoot(tmpDir), /robots\.txt Sitemap URL out of sync/);
      const failReport = JSON.parse(
        fs.readFileSync(path.join(tmpDir, '.ci-reports', 'sync-validation.json'), 'utf8')
      );
      assert.equal(failReport.passed, false);
    });
  });

  it('rejects footer copyright year drift, missing work highlights, missing skills, and out-of-sync outputs', () => {
    const year = new Date().getUTCFullYear();
    const base = makeValidRepoInputs();

    const wrongYearHtml = base.indexHtml.replace(
      `${year} ${resume.basics.name}`,
      `${year - 1} ${resume.basics.name}`
    );
    assert.throws(
      () => validateSyncState({ ...base, indexHtml: wrongYearHtml }),
      /Footer missing current copyright year/
    );

    const firstHighlight = resume.work[0].highlights[0];
    const missingHighlightHtml = base.indexHtml.replace(firstHighlight, 'Deleted highlight text');
    assert.throws(
      () => validateSyncState({ ...base, indexHtml: missingHighlightHtml }),
      /missing highlight/
    );

    const missingSkillHtml = base.indexHtml.replace(
      `<li class="tag-item">${resume.skills[0].name}`,
      '<li class="tag-item">Removed Skill Placeholder'
    );
    assert.throws(
      () => validateSyncState({ ...base, indexHtml: missingSkillHtml }),
      /#skills missing skill/
    );

    const brokenLlms = base.llmsTxt.replace('/contact.vcf', '/removed.vcf');
    assert.throws(
      () => validateSyncState({ ...base, llmsTxt: brokenLlms }),
      /llms\.txt missing contactVcfUrl/
    );

    const removedExpArticle = base.indexHtml.replace(
      /<section id="experience"[\s\S]*?<article>[\s\S]*?<\/article>/,
      '<section id="experience">'
    );
    assert.throws(
      () => validateSyncState({ ...base, indexHtml: removedExpArticle }),
      /#experience article count mismatch/
    );

    assert.throws(
      () =>
        validateSyncState({ ...base, webmanifest: { ...base.webmanifest, short_name: 'Drift' } }),
      /AssertionError/
    );

    assert.throws(
      () =>
        validateSyncState({
          ...base,
          sitemapXml: base.sitemapXml.replace('/architecture/', '/x/'),
        }),
      /sitemap\.xml missing/
    );

    assert.throws(
      () =>
        validateSyncState({
          ...base,
          robotsTxt: 'User-agent: *\nAllow: /\nSitemap: https://wrong.example/sitemap.xml\n',
        }),
      /robots\.txt Sitemap URL out of sync/
    );

    assert.throws(
      () =>
        validateSyncState({
          ...base,
          commandPanelJs: base.commandPanelJs.replace("from 'site-config'", "from 'legacy'"),
        }),
      /command-menu-panel\.js must import from 'site-config'/
    );

    const customYearResume = structuredClone(resume);
    customYearResume.meta = { ...customYearResume.meta, copyrightYear: year - 1 };
    assert.throws(
      () => validateSyncState({ ...base, resume: customYearResume, currentYear: undefined }),
      /Footer missing current copyright year/
    );

    assert.throws(
      () =>
        validateSyncState({
          ...base,
          notFoundHtml: base.notFoundHtml.replace('Principal Technologist', 'Stale Label'),
        }),
      /404\.html subtitle out of sync/
    );
  });

  it('rejects broken internal HTML anchors and broken command-menu-panel section hashes', () => {
    const base = makeValidRepoInputs();
    const brokenAnchorHtml = base.indexHtml.replace('href="#about"', 'href="#missing-target"');
    assert.throws(
      () => validateSyncState({ ...base, indexHtml: brokenAnchorHtml }),
      /Broken internal anchor #missing-target/
    );

    const brokenCommandJs = base.commandPanelJs.replace(
      'function getGroups(isHome) {',
      "function getGroups(isHome) {\n    const href = '#deleted-section';"
    );
    assert.throws(
      () => validateSyncState({ ...base, commandPanelJs: brokenCommandJs }),
      /Broken command-menu anchor #deleted-section/
    );
  });

  it('rejects malformed resume.json schemas, invalid contact.vcf, and expiring security.txt', () => {
    const badEmail = structuredClone(resume);
    badEmail.basics.email = 'not-an-email';
    assert.throws(() => validateResumeSchema(badEmail), /basics\.email invalid/);

    const badDate = structuredClone(resume);
    badDate.work[1].startDate = '2025-01';
    badDate.work[1].endDate = '2020-01';
    assert.throws(() => validateResumeSchema(badDate), /endDate precedes startDate/);

    const badEduDate = structuredClone(resume);
    badEduDate.education[0].startDate = '2024';
    badEduDate.education[0].endDate = '2020';
    assert.throws(() => validateResumeSchema(badEduDate), /education endDate precedes startDate/);

    const nonHttps = structuredClone(resume);
    nonHttps.basics.profiles[0].url = 'http://github.com/example';
    assert.throws(() => validateResumeSchema(nonHttps), /Invalid profile URL/);

    const base = makeValidRepoInputs();
    assert.throws(
      () => validateSyncState({ ...base, contactVcf: 'BEGIN:VCARD\nEND:VCARD' }),
      /contact\.vcf must use CRLF/
    );

    const soonExpires = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
    const expiringSec = base.securityTxt.replace(/^Expires:.*$/m, `Expires: ${soonExpires}`);
    assert.throws(
      () => validateSyncState({ ...base, securityTxt: expiringSec }),
      /Expires < 30 days/
    );
  });
});

describe('performance budget & vitals evaluators', () => {
  it('accepts valid asset sizes and Web Vitals within budgets', () => {
    const { initialJsBytes, combinedFontsBytes } = evaluateAssetBudgets(
      makeValidAssetSizes(),
      BUDGETS
    );
    assert.equal(initialJsBytes, 2600);
    assert.equal(combinedFontsBytes, 24000);
    evaluateVitalsBudgets(
      {
        cls: 0.002,
        lcpMs: 1200,
        fcpMs: 800,
        totalTransferBytes: 50000,
        eagerPanelLoaded: false,
      },
      BUDGETS,
      [{ route: '/', width: 390, scrollWidth: 390, clientWidth: 390 }]
    );
  });

  it('rejects every asset byte budget breach', () => {
    const overages = [
      ['screenCssBytes', BUDGETS.screenCssMaxBytes + 1],
      ['subpageCssBytes', BUDGETS.subpageCssMaxBytes + 1],
      ['printCssBytes', BUDGETS.printCssMaxBytes + 1],
      ['commandMenuJsBytes', BUDGETS.initialJsMaxBytes],
      ['commandMenuPanelJsBytes', BUDGETS.lazyPanelJsMaxBytes + 1],
      ['webmcpJsBytes', BUDGETS.webmcpJsMaxBytes + 1],
      ['monoFontBytes', BUDGETS.combinedFontsMaxBytes],
      ['indexHtmlBytes', BUDGETS.indexHtmlMaxBytes + 1],
      ['notFoundHtmlBytes', BUDGETS.notFoundHtmlMaxBytes + 1],
      ['avatarJpgBytes', BUDGETS.avatarJpgMaxBytes + 1],
      ['avatarAvif224Bytes', BUDGETS.avatarAvifMaxBytes + 1],
    ];

    for (const [key, val] of overages) {
      const fixture = { ...makeValidAssetSizes(), [key]: val };
      assert.throws(() => evaluateAssetBudgets(fixture, BUDGETS), /exceed/);
    }
  });

  it('rejects Web Vitals threshold breaches, eager lazy panel/WebMCP load, null metrics, and horizontal overflow', () => {
    const valid = {
      cls: 0.001,
      lcpMs: 900,
      fcpMs: 700,
      totalTransferBytes: 40000,
      eagerPanelLoaded: false,
      eagerWebmcpLoaded: false,
    };
    assert.throws(
      () => evaluateVitalsBudgets({ ...valid, eagerPanelLoaded: true }, BUDGETS),
      /not load during initial/
    );
    assert.throws(
      () => evaluateVitalsBudgets({ ...valid, eagerWebmcpLoaded: true }, BUDGETS),
      /Lazy WebMCP JS/
    );
    assert.throws(() => evaluateVitalsBudgets({ ...valid, cls: 0.02 }, BUDGETS), /CLS/);
    assert.throws(() => evaluateVitalsBudgets({ ...valid, lcpMs: 2600 }, BUDGETS), /LCP/);
    assert.throws(() => evaluateVitalsBudgets({ ...valid, lcpMs: null }, BUDGETS), /LCP/);
    assert.throws(() => evaluateVitalsBudgets({ ...valid, fcpMs: 1900 }, BUDGETS), /FCP/);
    assert.throws(() => evaluateVitalsBudgets({ ...valid, fcpMs: null }, BUDGETS), /FCP/);
    assert.throws(
      () =>
        evaluateVitalsBudgets(
          { ...valid, totalTransferBytes: BUDGETS.totalMobileTransferMaxBytes + 1 },
          BUDGETS
        ),
      /payload/
    );
    assert.throws(
      () =>
        evaluateVitalsBudgets(valid, BUDGETS, [
          { route: '/quality/', width: 320, scrollWidth: 321, clientWidth: 320 },
        ]),
      /Horizontal overflow/
    );
  });
});

describe('quality gate evaluator', () => {
  const allPassInput = {
    lintReport: { passed: true },
    unitReport: { passed: true },
    securityReport: { passed: true },
    syncReport: { passed: true, checks: [{ name: 'c1', passed: true }] },
    pdfReport: { passed: true, pages: 1, maxPages: 1, blockedExternalRequests: 0 },
    ogReport: { passed: true, bytes: 32000, blockedExternalRequests: 0 },
    htmlReport: { valid: true, fileCount: 4, errorCount: 0, warningCount: 0 },
    webmcpEvaluation: {
      passed: true,
      toolCount: 6,
      contractPassCount: 6,
      expectedToolCount: 6,
    },
    webmcpJsBytes: 2500,
    cypressReport: {
      totalTests: 20,
      totalPassed: 20,
      totalFailed: 0,
      a11y: { violations: 0, checksRun: 16 },
      mobile: { failures: 0, checksRun: 6 },
      network: { pagesChecked: 4, externalRequests: 0 },
      webmcp: { checksRun: 6, failures: 0 },
    },
    perfReport: {
      passed: true,
      overflowChecksCount: 16,
      assetSizes: { webmcpJsBytes: 2500 },
      mobileVitals: {
        totalTransferBytes: 48000,
        fcpMs: 600,
        lcpMs: 900,
        cls: 0,
        eagerWebmcpLoaded: false,
      },
    },
    lycheeExit: 'success',
    expiryDays: 300,
    pdfSize: '25.0 KB',
  };

  it('computes pass when all 11 gates pass and pending when only lychee or webmcp browser audit is unset', () => {
    const passResult = evaluateQualityGates(allPassInput);
    assert.equal(passResult.overallStatus, 'pass');
    assert.equal(passResult.cards.length, 11);
    assert.ok(passResult.cards.every((c) => c.status === 'pass'));

    const pendingResult = evaluateQualityGates({ ...allPassInput, lycheeExit: undefined });
    assert.equal(pendingResult.overallStatus, 'pending');
    assert.equal(pendingResult.cards.find((c) => c.id === 'link-integrity').status, 'pending');

    const pendingWebmcp = evaluateQualityGates({
      ...allPassInput,
      cypressReport: { ...allPassInput.cypressReport, webmcp: undefined },
    });
    assert.equal(pendingWebmcp.overallStatus, 'pending');
    assert.equal(pendingWebmcp.cards.find((c) => c.id === 'webmcp-contract').status, 'pending');
  });

  it('marks overallStatus fail when any gate fails', () => {
    const cases = [
      { ...allPassInput, lintReport: { passed: false } },
      { ...allPassInput, unitReport: { passed: false } },
      { ...allPassInput, securityReport: { passed: false } },
      {
        ...allPassInput,
        htmlReport: { valid: false, fileCount: 4, errorCount: 2, warningCount: 0 },
      },
      { ...allPassInput, cypressReport: { ...allPassInput.cypressReport, totalFailed: 1 } },
      {
        ...allPassInput,
        cypressReport: { ...allPassInput.cypressReport, a11y: { violations: 1, checksRun: 16 } },
      },
      {
        ...allPassInput,
        cypressReport: { ...allPassInput.cypressReport, a11y: { violations: 0, checksRun: 12 } },
      },
      {
        ...allPassInput,
        cypressReport: {
          ...allPassInput.cypressReport,
          mobile: { failures: 1, checksRun: 6 },
        },
      },
      {
        ...allPassInput,
        cypressReport: {
          ...allPassInput.cypressReport,
          network: { pagesChecked: 4, externalRequests: 1 },
        },
      },
      {
        ...allPassInput,
        webmcpEvaluation: { passed: false, contractPassCount: 5, expectedToolCount: 6 },
      },
      { ...allPassInput, webmcpJsBytes: MAX_WEBMCP_JS_BYTES + 1 },
      { ...allPassInput, webmcpJsBytes: 0 },
      {
        ...allPassInput,
        webmcpJsBytes: null,
        perfReport: {
          ...allPassInput.perfReport,
          assetSizes: { webmcpJsBytes: MAX_WEBMCP_JS_BYTES + 1 },
        },
      },
      {
        ...allPassInput,
        perfReport: {
          ...allPassInput.perfReport,
          mobileVitals: { ...allPassInput.perfReport.mobileVitals, eagerWebmcpLoaded: true },
        },
      },
      {
        ...allPassInput,
        cypressReport: {
          ...allPassInput.cypressReport,
          webmcp: { checksRun: 6, failures: 1 },
        },
      },
      {
        ...allPassInput,
        cypressReport: {
          ...allPassInput.cypressReport,
          webmcp: { checksRun: 3, failures: 0 },
        },
      },
      { ...allPassInput, perfReport: { ...allPassInput.perfReport, passed: false } },
      { ...allPassInput, expiryDays: 29 },
      { ...allPassInput, lycheeExit: 'failure' },
    ];
    for (const input of cases) {
      assert.equal(evaluateQualityGates(input).overallStatus, 'fail');
    }
  });
});

describe('shared lib helpers (html, io, site-config)', () => {
  it('escapes HTML entities including single quotes and sanitizes URLs', () => {
    assert.equal(
      escapeHtml(`<a href="x" title='y'>&</a>`),
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;'
    );
    assert.equal(sanitizeHref('/quality/'), '/quality/');
    assert.equal(sanitizeHref('#projects'), '#projects');
    assert.equal(sanitizeHref('/quality/', { allowRelative: false }), '');
    assert.equal(sanitizeHref('https://example.com/a'), 'https://example.com/a');
    assert.equal(sanitizeHref('mailto:a@b.com'), '');
    assert.equal(sanitizeHref('mailto:a@b.com', { allowMailto: true }), 'mailto:a@b.com');
    assert.equal(sanitizeHref('javascript:alert(1)'), '');
    assert.equal(sanitizeHref('data:text/html,<script>alert(1)</script>'), '');
  });

  it('normalizes base URLs and pathnames', () => {
    assert.equal(normalizeBaseUrl(' https://example.com/// '), 'https://example.com');
    assert.equal(toPathname('https://example.com/quality/report.json'), '/quality/report.json');
    assert.equal(toPathname('/resume.pdf'), '/resume.pdf');
    assert.equal(toPathname('not a url', '/fallback'), '/fallback');
  });

  it('derives command menu config dynamically from resume.json and drops empty sections', () => {
    const partialResume = {
      basics: {
        name: 'Jane Doe',
        email: 'jane@example.com',
        url: 'https://janedoe.example',
        summary: 'Summary text',
        profiles: [{ network: 'GitHub', url: 'https://github.com/janedoe' }],
      },
      work: [{ name: 'Acme', position: 'Engineer' }],
      projects: [],
      skills: [{ name: 'Testing' }],
      publications: [],
      awards: [],
      education: [],
      languages: [{ language: 'English', fluency: 'Native' }],
      meta: { canonical: 'https://janedoe.example', resumePdf: '/jane.pdf' },
    };
    const cfg = buildCommandMenuConfig(partialResume);
    assert.equal(cfg.email, 'jane@example.com');
    assert.equal(cfg.host, 'janedoe.example');
    assert.equal(cfg.endpoints.resumePdf, '/jane.pdf');
    assert.equal(cfg.endpoints.contactVcfFilename, 'jane-doe.vcf');
    assert.deepEqual(
      cfg.sections.map((s) => s.id),
      ['about', 'experience', 'skills', 'languages']
    );
  });
});

describe('asset, PDF, PNG, E2E, and Architecture helpers', () => {
  it('rewrites exact asset paths without prefix collisions', () => {
    const input =
      '<script src="/assets/js/command-menu.js"></script><script src="/assets/js/command-menu-panel.js"></script>';
    const output = rewriteAssetRefs(input, {
      '/assets/js/command-menu.js': '/assets/js/command-menu.1111aaaa.js',
      '/assets/js/command-menu-panel.js': '/assets/js/command-menu-panel.2222bbbb.js',
    });
    assert.ok(output.includes('/assets/js/command-menu.1111aaaa.js'));
    assert.ok(output.includes('/assets/js/command-menu-panel.2222bbbb.js'));
    assert.ok(!output.includes('command-menu.1111aaaa.js-panel'));
  });

  it('counts PDF pages across dictionary key orders and validates PDF constraints', () => {
    assert.equal(countPdfPages(Buffer.from('<< /Count 1 /Type /Pages >>', 'latin1')), 1);
    assert.equal(
      countPdfPages(
        Buffer.from('<< /Type /Pages /Count 3 >> << /Type /Pages /Count 1 >>', 'latin1')
      ),
      3
    );
    assert.equal(countPdfPages(Buffer.from('/Type /Page\n/Type /Page\n', 'latin1')), 2);
    assert.equal(countPdfPages(Buffer.from('plain text', 'latin1')), 0);

    const valid = makeMockPdf();
    assert.equal(validatePdfBuffer(valid, 1).pageCount, 1);

    assert.throws(() => validatePdfBuffer(Buffer.from('NOTPDF')), /%PDF-/);
    assert.throws(() => validatePdfBuffer(Buffer.from('%PDF-short')), /unexpectedly small/);
    assert.throws(() => validatePdfBuffer(makeMockPdf({ extra: '' })), /StructTreeRoot/);
    assert.throws(
      () => validatePdfBuffer(makeMockPdf({ extra: '/StructTreeRoot /Subtype /Type3' })),
      /Type 3/
    );
    assert.throws(
      () => validatePdfBuffer(makeMockPdf({ extra: '/StructTreeRoot /Subtype /Image' })),
      /embedded raster images/
    );
    assert.throws(
      () => validatePdfBuffer(makeMockPdf({ dict: '<< /Count 2 /Type /Pages >>' }), 1),
      /violates maxPdfPages=1/
    );
  });

  it('renders architecture overview HTML with or without asset-manifest.json', () => {
    withTempDir('arch-page-test-', (tmpDir) => {
      fs.copyFileSync(path.join(ROOT, 'resume.json'), path.join(tmpDir, 'resume.json'));
      buildArchitecturePage({ rootDir: tmpDir });
      const archPath = path.join(tmpDir, '_site', 'architecture', 'index.html');
      const unhashedHtml = fs.readFileSync(archPath, 'utf8');
      assert.ok(unhashedHtml.includes('Architecture Overview'));
      assert.ok(unhashedHtml.includes('/assets/css/subpage.css'));
      assert.ok(unhashedHtml.includes('href="/quality/"'));

      fs.mkdirSync(path.join(tmpDir, '.ci-reports'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, '.ci-reports', 'asset-manifest.json'),
        JSON.stringify({ subpageCssUrl: '/assets/css/subpage.deadbeef.css' }),
        'utf8'
      );
      buildArchitecturePage({ rootDir: tmpDir });
      const hashedHtml = fs.readFileSync(archPath, 'utf8');
      assert.ok(hashedHtml.includes('/assets/css/subpage.deadbeef.css'));
    });
  });

  it('resolves Cypress browser from CYPRESS_BROWSER override or system binaries', () => {
    const prevBrowser = process.env.CYPRESS_BROWSER;
    try {
      process.env.CYPRESS_BROWSER = 'firefox';
      assert.equal(resolveBrowser(), 'firefox');
      delete process.env.CYPRESS_BROWSER;
      const detected = resolveBrowser();
      assert.ok(detected === 'chrome' || detected === 'chromium');
    } finally {
      if (prevBrowser === undefined) {
        delete process.env.CYPRESS_BROWSER;
      } else {
        process.env.CYPRESS_BROWSER = prevBrowser;
      }
    }
  });
});

describe('PDF and PNG normalization helpers', () => {
  it('counts PDF pages from Pages /Count dictionary or fallback /Page objects', () => {
    assert.equal(countPdfPages(Buffer.from('%PDF-1.4 << /Type /Pages /Count 1 >>')), 1);
    assert.equal(countPdfPages(Buffer.from('%PDF-1.4 << /Type /Page >> << /Type /Page >>')), 2);
    assert.equal(countPdfPages(Buffer.from('not a pdf')), 0);
  });

  it('inspects PDF dictionaries with reordered /Count and /Type /Pages keys and normalizes timestamps', () => {
    const tailMarker = 'trailer\n';
    const samplePdf = `%PDF-1.4\n1 0 obj\n<< /Count 1 /Kids [2 0 R] /Type /Pages >>\nendobj\n3 0 obj\n<< /CreationDate (D:20250102030405Z) /ModDate (D:20250102030405-08'00') /Title (Resume) >>\nendobj\n${tailMarker}/StructTreeRoot 4 0 R\n`;
    const buf = Buffer.from(samplePdf, 'latin1');

    const inspected = inspectPdfBuffer(buf);
    assert.equal(inspected.hasMagicHeader, true);
    assert.equal(inspected.pages, 1);
    assert.equal(inspected.tagged, true);
    assert.equal(inspected.type3Fonts, false);
    assert.equal(inspected.embeddedImages, false);

    const fixedMs = Date.UTC(2026, 10, 13, 12, 34, 56);
    const normalized = normalizePdfTimestamps(buf, fixedMs);
    assert.equal(normalized.length, buf.length);
    const normalizedText = normalized.toString('latin1');
    assert.ok(normalizedText.includes('/CreationDate (D:20261113123456Z)'));
    assert.ok(normalizedText.includes("/ModDate (D:20261113123456+00'00')"));
    assert.equal(normalizedText.indexOf(tailMarker), samplePdf.indexOf(tailMarker));
  });

  it('normalizes two PNG encodings of identical scanlines into byte-identical buffers', () => {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(2, 0);
    ihdrData.writeUInt32BE(2, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 2;
    const ihdr = buildTestPngChunk('IHDR', ihdrData);
    const iend = buildTestPngChunk('IEND', Buffer.alloc(0));
    const scanlines = Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 255]);

    const deflatedFast = zlib.deflateSync(scanlines, { level: 1 });
    const pngFast = Buffer.concat([signature, ihdr, buildTestPngChunk('IDAT', deflatedFast), iend]);

    const deflatedSplit = zlib.deflateSync(scanlines, { level: 6 });
    const mid = Math.floor(deflatedSplit.length / 2);
    const pngSplit = Buffer.concat([
      signature,
      ihdr,
      buildTestPngChunk('IDAT', deflatedSplit.subarray(0, mid)),
      buildTestPngChunk('IDAT', deflatedSplit.subarray(mid)),
      iend,
    ]);

    assert.equal(Buffer.compare(pngFast, pngSplit) !== 0, true);
    assert.deepEqual(normalizePng(pngFast), normalizePng(pngSplit));
    assert.throws(() => normalizePng(Buffer.from('not-a-png')), /Invalid PNG signature/);
  });
});

describe('HTML and asset minifiers', () => {
  it('strips comments, compacts JSON-LD safely, and preserves pre/style/textarea and inline spacing', () => {
    const input = `<!DOCTYPE html>
<html>
  <head>
    <!-- comment -->
    <style>.a { color: red;\n  margin: 0; }</style>
    <script type="application/ld+json">
      {
        "name": "Test </div>",
        "url": "https://example.com"
      }
    </script>
    <script>  console.log('hi');  </script>
  </head>
  <body>
    <textarea>  keep
  lines  </textarea>
    <pre>  line 1
    line 2  </pre>
    <span>One</span> <span>Two</span>
  </body>
</html>`;
    const output = minifyHtml(input);
    assert.ok(!output.includes('<!-- comment -->'));
    assert.ok(output.includes('<style>.a{color:red;margin:0}</style>'));
    assert.ok(output.includes('<textarea>  keep\n  lines  </textarea>'));
    assert.ok(output.includes('<pre>  line 1\n    line 2  </pre>'));
    assert.ok(output.includes("<script>console.log('hi');</script>"));
    assert.ok(output.includes('<\\/div>'));
    assert.ok(output.includes('<span>One</span> <span>Two</span>'));
    assert.ok(output.endsWith('\n'));

    const invalidJsonLd = '<script type="application/ld+json">{ bad json }</script>';
    assert.ok(minifyHtml(invalidJsonLd).includes(invalidJsonLd));
  });

  it('minifies CSS and JS via esbuild while preserving --font custom property commas', async () => {
    await withTempDirAsync('minify-assets-test-', async (tmpSite) => {
      await minifyCssFiles(tmpSite);
      const stylesCss = fs.readFileSync(path.join(tmpSite, 'assets', 'css', 'styles.css'), 'utf8');
      assert.ok(stylesCss.includes('--font-mono:'));
      assert.ok(stylesCss.includes('"Geist Mono", "Geist Mono Fallback"'));
      assert.ok(stylesCss.length < fs.statSync(path.join(ROOT, 'src', 'styles.css')).size);

      fs.mkdirSync(path.join(tmpSite, 'assets', 'js'), { recursive: true });
      for (const jsFile of [
        'theme-init.js',
        'theme.js',
        'command-menu.js',
        'command-menu-panel.js',
        'webmcp.js',
      ]) {
        fs.copyFileSync(
          path.join(ROOT, 'assets', 'js', jsFile),
          path.join(tmpSite, 'assets', 'js', jsFile)
        );
      }
      await minifyJsFiles(tmpSite);
      const minCmd = fs.readFileSync(path.join(tmpSite, 'assets', 'js', 'command-menu.js'), 'utf8');
      const minPanel = fs.readFileSync(
        path.join(tmpSite, 'assets', 'js', 'command-menu-panel.js'),
        'utf8'
      );
      const minWebmcp = fs.readFileSync(path.join(tmpSite, 'assets', 'js', 'webmcp.js'), 'utf8');
      assert.ok(
        minCmd.length < fs.statSync(path.join(ROOT, 'assets', 'js', 'command-menu.js')).size
      );
      assert.ok(
        minPanel.length < fs.statSync(path.join(ROOT, 'assets', 'js', 'command-menu-panel.js')).size
      );
      assert.ok(
        minWebmcp.length <
          fs.statSync(path.join(ROOT, 'assets', 'js', 'webmcp.js')).size +
            fs.statSync(path.join(ROOT, 'src', 'js', 'webmcp-tools.mjs')).size
      );
      assert.ok(minWebmcp.length <= BUDGETS.webmcpJsMaxBytes);
      assert.ok(minWebmcp.includes('initWebMcp'));
      assert.ok(minWebmcp.includes('search_resume'));
      assert.ok(minWebmcp.includes('/feed.xml'));
    });
  });

  it('collapses container boundaries while preserving inline link spacing', () => {
    const input = '<ul><li>\n  <a href="/a">A</a> <a href="/b">B</a>\n</li></ul>';
    const output = minifyHtml(input);
    assert.equal(output, '<ul><li><a href="/a">A</a> <a href="/b">B</a></li></ul>\n');
  });

  it('preserves whitespace inside <pre> blocks and handles comment/raw-tag ordering safely', () => {
    const input =
      '<div><!-- <script>fake()</script> -->\n  <pre>  $100 $& __HTML_MINIFY_PRESERVE_0__  </pre>\n  <script>/* <!-- kept --> */ console.log("ok");</script>\n</div>';
    const output = minifyHtml(input);
    assert.ok(!output.includes('fake()'));
    assert.ok(output.includes('<pre>  $100 $& __HTML_MINIFY_PRESERVE_0__  </pre>'));
    assert.ok(output.includes('<script>/* <!-- kept --> */ console.log("ok");</script>'));
  });
});

describe('static server & html-validate checks', () => {
  it('handles 200, 301 trailing-slash redirect, 400, 403 traversal/symlink, 404, 405, and HEAD', async () => {
    await withTempDirAsync('serve-test-', async (tmpRoot) => {
      const tmpDir = path.join(tmpRoot, '_site');
      const outsideFile = path.join(tmpRoot, 'secret.txt');
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'index.html'), '<h1>Home</h1>', 'utf8');
      fs.writeFileSync(path.join(tmpDir, '404.html'), '<h1>Custom 404</h1>', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'app.css'), 'body{margin:0}', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'data.unknownext'), 'raw', 'utf8');
      fs.mkdirSync(path.join(tmpDir, 'quality'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'quality', 'index.html'), '<h1>Quality</h1>', 'utf8');
      fs.writeFileSync(outsideFile, 'top-secret', 'utf8');
      fs.symlinkSync(outsideFile, path.join(tmpDir, 'leak.txt'));

      const server = createStaticServer(tmpDir);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      try {
        const home = await httpRequest(port, '/');
        assert.equal(home.status, 200);
        assert.equal(home.headers['x-content-type-options'], 'nosniff');
        assert.match(home.headers['content-type'], /text\/html/);
        assert.equal(home.body, '<h1>Home</h1>');

        const redirect = await httpRequest(port, '/quality?v=1');
        assert.equal(redirect.status, 301);
        assert.equal(redirect.headers.location, '/quality/?v=1');

        const headCss = await httpRequest(port, '/app.css', 'HEAD');
        assert.equal(headCss.status, 200);
        assert.match(headCss.headers['content-type'], /text\/css/);
        assert.equal(headCss.body, '');

        const post = await httpRequest(port, '/', 'POST');
        assert.equal(post.status, 405);
        assert.equal(post.headers.allow, 'GET, HEAD');

        const headQuality = await httpRequest(port, '/quality/', 'HEAD');
        assert.equal(headQuality.status, 200);
        assert.equal(headQuality.body, '');

        const binRes = await httpRequest(port, '/data.unknownext');
        assert.equal(binRes.status, 200);
        assert.equal(binRes.headers['content-type'], 'application/octet-stream');

        const traversalRaw = await httpRequest(port, '/../../etc/passwd');
        assert.equal(traversalRaw.status, 403);

        const traversalEncoded = await httpRequest(port, '/%2e%2e/etc/passwd');
        assert.equal(traversalEncoded.status, 403);

        const traversalSlashEncoded = await httpRequest(port, '/%2e%2e%2fetc/passwd');
        assert.equal(traversalSlashEncoded.status, 403);

        const symlinkLeak = await httpRequest(port, '/leak.txt');
        assert.equal(symlinkLeak.status, 403);

        const doubleSlash = await httpRequest(port, '//evil.test/foo');
        assert.equal(doubleSlash.status, 400);

        const crlf = await httpRequest(port, '/foo%0d%0abar');
        assert.equal(crlf.status, 400);

        const nullByte = await httpRequest(port, '/foo%00bar');
        assert.equal(nullByte.status, 400);

        const malformed = await httpRequest(port, '/%E0%A4%A');
        assert.equal(malformed.status, 400);

        const notFoundCustom = await httpRequest(port, '/does-not-exist');
        assert.equal(notFoundCustom.status, 404);
        assert.equal(notFoundCustom.body, '<h1>Custom 404</h1>');

        fs.unlinkSync(path.join(tmpDir, '404.html'));
        const notFoundPlain = await httpRequest(port, '/does-not-exist');
        assert.equal(notFoundPlain.status, 404);
        assert.equal(notFoundPlain.body, 'Not Found');
      } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it('starts and stops ephemeral static servers via serve.mjs and re-exports cleanly in browser.mjs', async () => {
    assert.equal(browserStartStaticServer, startStaticServer);
    assert.equal(browserStopStaticServer, stopStaticServer);

    await withTempDirAsync('start-stop-serve-', async (tmpDir) => {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), '<p>OK</p>', 'utf8');
      const { server, baseUrl, port } = await startStaticServer(tmpDir);
      assert.equal(baseUrl, `http://127.0.0.1:${port}`);
      const res = await httpRequest(port, '/');
      assert.equal(res.status, 200);
      assert.equal(res.body, '<p>OK</p>');

      await stopStaticServer(server);
      await stopStaticServer(server);
      await stopStaticServer(null);
      assert.equal(server.listening, false);
    });
  });

  it('keeps prod-smoke.mjs free of third-party dependencies so CI smoke tests run without npm install', () => {
    const scriptsRoot = path.join(ROOT, 'scripts');
    const entry = path.join(scriptsRoot, 'prod-smoke.mjs');
    const visited = new Set();
    const queue = [entry];

    while (queue.length > 0) {
      const filePath = queue.shift();
      if (visited.has(filePath)) continue;
      visited.add(filePath);

      const source = fs.readFileSync(filePath, 'utf8');
      const specifiers = [
        ...[
          ...source.matchAll(/^\s*(?:import|export)\s+(?:[\s\S]*?\sfrom\s+)?['"]([^'"]+)['"]/gm),
        ].map((m) => m[1]),
        ...[...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
      ];

      for (const spec of specifiers) {
        if (spec.startsWith('node:')) continue;
        assert.ok(
          spec.startsWith('./') || spec.startsWith('../'),
          `prod-smoke.mjs transitive graph must not depend on npm package "${spec}" (in ${path.relative(ROOT, filePath)})`
        );
        const resolved = path.resolve(path.dirname(filePath), spec);
        assert.ok(
          resolved.startsWith(scriptsRoot + path.sep),
          `prod-smoke.mjs local import escaped scripts/: ${resolved}`
        );
        queue.push(resolved);
      }
    }

    withTempDir('prod-smoke-zero-deps-', (tmpDir) => {
      for (const srcPath of visited) {
        const destPath = path.join(tmpDir, path.relative(ROOT, srcPath));
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.copyFileSync(srcPath, destPath);
      }

      const isolatedEntry = path.join(tmpDir, 'scripts', 'prod-smoke.mjs');
      const importCheck = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { runSmokeTests } from ${JSON.stringify(pathToFileURL(isolatedEntry).href)}; console.log(typeof runSmokeTests);`,
        ],
        { cwd: tmpDir, encoding: 'utf8' }
      );
      assert.equal(importCheck.trim(), 'function');
    });
  });

  it('rejects invalid HTML5 markup in validateHtmlFiles', async () => {
    await withTempDirAsync('html-val-test-', async (tmpDir) => {
      const siteDir = path.join(tmpDir, 'site');
      const reportsDir = path.join(tmpDir, 'reports');
      fs.mkdirSync(siteDir, { recursive: true });
      fs.writeFileSync(
        path.join(siteDir, 'valid.html'),
        '<!DOCTYPE html><html lang="en"><head><title>Ok</title></head><body><h1>Ok</h1></body></html>',
        'utf8'
      );

      const passSummary = await validateHtmlFiles(siteDir, reportsDir);
      assert.equal(passSummary.valid, true);
      assert.equal(passSummary.errorCount, 0);

      fs.writeFileSync(
        path.join(siteDir, 'invalid.html'),
        '<!DOCTYPE html><html lang="en"><head><title>Bad</title></head><body><img src="/a.png"><p id="dup">1</p><p id="dup">2</p></body></html>',
        'utf8'
      );
      const failSummary = await validateHtmlFiles(siteDir, reportsDir);
      assert.equal(failSummary.valid, false);
      assert.ok(failSummary.errorCount >= 2);
      const reportJson = JSON.parse(
        fs.readFileSync(path.join(reportsDir, 'html-validate.json'), 'utf8')
      );
      assert.equal(reportJson.valid, false);
    });
  });
});

describe('theme-init graceful degradation', () => {
  it('falls back cleanly when localStorage and matchMedia throw', () => {
    const code = esbuild.buildSync({
      entryPoints: [path.join(ROOT, 'assets/js/theme-init.js')],
      bundle: true,
      write: false,
      format: 'iife',
    }).outputFiles[0].text;
    const runInit = ({
      storedThrows = false,
      storedValue = null,
      mqThrows = false,
      dark = false,
    }) => {
      const classes = new Set();
      const metas = [
        {
          content: '#fafaf8',
          setAttribute(_k, v) {
            this.content = v;
          },
        },
        {
          content: '#0d0c0a',
          setAttribute(_k, v) {
            this.content = v;
          },
        },
      ];
      const sandbox = {
        document: {
          documentElement: {
            classList: {
              add: (...tokens) => {
                for (const t of tokens) classes.add(t);
              },
              toggle: (token, force) => {
                if (force) classes.add(token);
                else classes.delete(token);
              },
            },
          },
          querySelectorAll: () => metas,
        },
        localStorage: {
          getItem() {
            if (storedThrows) throw new Error('SecurityError');
            return storedValue;
          },
        },
        window: {
          matchMedia() {
            if (mqThrows) throw new Error('matchMedia disabled');
            return { matches: dark };
          },
        },
      };
      vm.runInNewContext(code, sandbox);
      return { classes, metas };
    };

    const restricted = runInit({ storedThrows: true, mqThrows: true });
    assert.ok(restricted.classes.has('js'));
    assert.ok(restricted.classes.has('light'));
    assert.ok(!restricted.classes.has('dark'));
    assert.deepEqual(
      restricted.metas.map((m) => m.content),
      ['#fafaf8', '#fafaf8']
    );

    const darkFallback = runInit({ storedThrows: true, dark: true });
    assert.ok(darkFallback.classes.has('js'));
    assert.ok(darkFallback.classes.has('dark'));
    assert.ok(!darkFallback.classes.has('light'));
    assert.deepEqual(
      darkFallback.metas.map((m) => m.content),
      ['#0d0c0a', '#0d0c0a']
    );
  });
});

describe('resume.json and manifest schema invariants', () => {
  it('uses valid email, URLs, and ISO dates in resume.json', () => {
    validateResumeSchema(resume);
  });

  it('includes 192x192, 512x512, maskable icons in site.webmanifest and every icon file exists on disk', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'site.webmanifest'), 'utf8'));
    const sizes = manifest.icons.map((i) => `${i.sizes}:${i.purpose || 'default'}`);
    assert.ok(sizes.some((s) => s.startsWith('192x192:')));
    assert.ok(sizes.some((s) => s === '512x512:any'));
    assert.ok(sizes.some((s) => s === '512x512:maskable'));

    for (const icon of manifest.icons) {
      const filePath = path.join(ROOT, icon.src.replace(/^\//, ''));
      assert.ok(fs.existsSync(filePath), `Manifest icon missing on disk: ${icon.src}`);
      assert.ok(fs.statSync(filePath).size > 0, `Manifest icon empty: ${icon.src}`);
    }
  });
});

describe('grounded resume search & AI retrieval evaluation gate', () => {
  it('tokenizes natural-language and technical queries with C#/.NET/CI-CD normalization and stopword stripping', () => {
    const tokens = tokenizeSearch('Does Guilherme have C# and CI/CD experience?', true);
    assert.ok(tokens.includes('dotnet'));
    assert.ok(tokens.includes('cicd'));
    assert.ok(tokens.includes('experience'));
    assert.ok(!tokens.includes('does'));
    assert.ok(!tokens.includes('guilherme'));
  });

  it('parses llms.txt into cited evidence tuples and matches recruiter queries accurately', () => {
    const llmsTxt = fs.readFileSync(path.join(ROOT, 'llms.txt'), 'utf8');
    const evidence = parseLlmsEvidence(llmsTxt);
    assert.ok(evidence.length >= 20);

    const adoMatches = matchResumeEvidence(evidence, 'Azure DevOps CI/CD pipelines', 3);
    assert.ok(adoMatches.length > 0);
    assert.equal(adoMatches[0].item[2], 'experience');
    assert.ok(adoMatches[0].item[1].includes('AVEVA'));

    const flakyMatches = matchResumeEvidence(evidence, 'StickyMinds flaky tests reliability', 3);
    assert.ok(flakyMatches.length > 0);
    assert.equal(flakyMatches[0].item[2], 'publications');

    const objEvidence = buildResumeEvidence(resume);
    assert.ok(objEvidence.length >= 20);
    assert.ok(scoreEvidenceItem(objEvidence[0], ['principal', 'technologist'], 'principal') > 0);
    assert.deepEqual(matchResumeEvidence(evidence, 'a'), []);
  });

  it('passes all 12 golden recruiter queries with 100% Pass@1, Hit@3, and citation groundedness, and rejects ungrounded mutations', () => {
    const llmsTxt = fs.readFileSync(path.join(ROOT, 'llms.txt'), 'utf8');
    const evalResult = evaluateAiReadiness({ resume, llmsTxt });
    assert.equal(evalResult.passed, true);
    assert.equal(evalResult.totalQueries, GOLDEN_RECRUITER_QUERIES.length);
    assert.equal(evalResult.passAt1Rate, 1);
    assert.equal(evalResult.hitAt3Rate, 1);
    assert.equal(evalResult.groundednessRate, 1);
    assert.equal(evalResult.withinTokenBudget, true);

    const hallucinatedLlms = `${llmsTxt.replace(
      '## Machine-Readable',
      '## Experience\n- Quantum Blockchain Hyperdrive Architect at MarsCorp (2099)\n  - Invented warp-speed teleportation compilers on Jupiter.\n\n## Machine-Readable'
    )}`;
    const hallucinatedEval = evaluateAiReadiness({ resume, llmsTxt: hallucinatedLlms });
    assert.equal(hallucinatedEval.passed, false);
    assert.ok(hallucinatedEval.groundednessRate < 1);
  });

  it('publishes aiEvaluation and webmcpEvaluation telemetry in /quality/report.json and renders benchmark sections on /quality/', () => {
    withTempDir('quality-ai-eval-', (tmpDir) => {
      const siteDir = path.join(tmpDir, '_site');
      const reportsDir = path.join(tmpDir, '.ci-reports');
      fs.mkdirSync(siteDir, { recursive: true });
      fs.mkdirSync(reportsDir, { recursive: true });
      fs.copyFileSync(path.join(ROOT, 'llms.txt'), path.join(siteDir, 'llms.txt'));

      buildQualityPage({ rootDir: ROOT, siteDir, reportsDir, resume });
      const qualityHtml = fs.readFileSync(path.join(siteDir, 'quality', 'index.html'), 'utf8');
      const qualityReport = JSON.parse(
        fs.readFileSync(path.join(siteDir, 'quality', 'report.json'), 'utf8')
      );

      assert.equal(qualityReport.gates.length, 11);
      assert.ok(qualityReport.aiEvaluation);
      assert.equal(qualityReport.aiEvaluation.passed, true);
      assert.equal(qualityReport.aiEvaluation.passAt1Rate, 1);
      assert.equal(qualityReport.aiEvaluation.groundednessRate, 1);
      assert.ok(qualityReport.flakyTriage);
      assert.equal(qualityReport.flakyTriage.passed, true);
      assert.equal(qualityReport.flakyTriage.classificationAccuracy, 1);
      assert.equal(qualityReport.flakyTriage.falseFlakeSuppressions, 0);
      assert.ok(qualityReport.webmcpEvaluation);
      assert.equal(qualityReport.webmcpEvaluation.passed, true);
      assert.equal(qualityReport.webmcpEvaluation.toolCount, 6);
      assert.equal(qualityReport.webmcpEvaluation.contractPassCount, 6);
      assert.ok(qualityHtml.includes('ai &amp; retrieval evaluation benchmark'));
      assert.ok(qualityHtml.includes('retrieval pass@1'));
      assert.ok(qualityHtml.includes('citation groundedness'));
      assert.ok(qualityHtml.includes('flaky test triage &amp; failure clustering benchmark'));
      assert.ok(qualityHtml.includes('triage accuracy'));
      assert.ok(qualityHtml.includes('webmcp agent tooling &amp; contract benchmark'));
      assert.ok(qualityHtml.includes('tool contracts'));
      assert.ok(qualityHtml.includes('lazy bundle budget'));
    });
  });

  it('normalizes volatile stack-trace noise and clusters multi-framework failures with 0 false suppressions', () => {
    const sig1 = normalizeFailureSignature(GOLDEN_TRIAGE_RUNS[0].rawLog);
    const sig2 = normalizeFailureSignature(GOLDEN_TRIAGE_RUNS[1].rawLog);
    assert.equal(sig1, sig2);
    assert.ok(sig1.includes('<UUID>'));
    assert.ok(sig1.includes('<HEX>'));
    assert.ok(sig1.includes(':<LINE>:<COL>'));

    const triage = evaluateFlakyTriage();
    assert.equal(triage.passed, true);
    assert.equal(triage.rawRunCount, 10);
    assert.equal(triage.clusterCount, 6);
    assert.equal(triage.classificationAccuracy, 1);
    assert.equal(triage.falseFlakeSuppressions, 0);
    assert.equal(triage.flakyClusters, 2);
    assert.equal(triage.regressionClusters, 3);
    assert.equal(triage.envClusters, 1);
  });

  it('parses node --test coverage tables and enforces minimum line, function, and branch thresholds', () => {
    const sampleOutput =
      'ℹ all files                     |  88.50 |    86.20 |   91.14 | \nℹ end of coverage report';
    const parsed = parseNodeCoverageReport(sampleOutput);
    assert.deepEqual(parsed, { lines: 88.5, branches: 86.2, functions: 91.14 });

    const passEval = evaluateCoverageThresholds(parsed, COVERAGE_THRESHOLDS);
    assert.equal(passEval.passed, true);
    assert.deepEqual(passEval.failures, []);

    const failEval = evaluateCoverageThresholds(
      { lines: 80, branches: 75, functions: 80 },
      COVERAGE_THRESHOLDS
    );
    assert.equal(failEval.passed, false);
    assert.equal(failEval.failures.length, 3);
    assert.equal(parseNodeCoverageReport('no table here'), null);
    assert.equal(evaluateCoverageThresholds(null).passed, false);
  });
});

describe('markdown parser and blog generator', () => {
  it('parses frontmatter, estimates reading time, and renders safe HTML5', () => {
    const raw = `---
title: Hello World
date: 2026-11-14
summary: A short summary
tags: [node, testing]
draft: false
---

## Section One

Read [the docs](https://example.com) and \`code()\`.

- First item
- Second item
`;
    const { data, content } = parseFrontmatter(raw);
    assert.equal(data.title, 'Hello World');
    assert.equal(data.date, '2026-11-14');
    assert.deepEqual(data.tags, ['node', 'testing']);
    assert.equal(data.draft, false);
    assert.equal(estimateReadingTime(content), 1);

    const html = renderMarkdown(content);
    assert.ok(html.includes('<h2>Section One</h2>'));
    assert.ok(html.includes('rel="noopener noreferrer"'));
    assert.ok(html.includes('<code>code()</code>'));
    assert.ok(html.includes('<ul>'));
  });

  it('loads posts, skips drafts, and builds /blog/, post pages, and /feed.xml', () => {
    withTempDir('blog-gen-', (tmpDir) => {
      const blogDir = path.join(tmpDir, 'content', 'blog');
      const siteDir = path.join(tmpDir, '_site');
      const reportsDir = path.join(tmpDir, '.ci-reports');
      fs.mkdirSync(blogDir, { recursive: true });
      fs.mkdirSync(siteDir, { recursive: true });
      fs.mkdirSync(reportsDir, { recursive: true });

      fs.writeFileSync(
        path.join(blogDir, '2026-11-14-published.md'),
        '---\ntitle: Published Post\ndate: 2026-11-14\nsummary: Live summary\ntags: [ci]\n---\n\nHello blog.',
        'utf8'
      );
      fs.writeFileSync(
        path.join(blogDir, '2026-11-15-draft.md'),
        '---\ntitle: Draft Post\ndate: 2026-11-15\ndraft: true\n---\n\nHidden.',
        'utf8'
      );

      const posts = loadBlogPosts(tmpDir);
      assert.equal(posts.length, 1);
      assert.equal(posts[0].slug, 'published');

      buildBlogPages({ rootDir: tmpDir, siteDir, reportsDir, resume });
      const indexHtml = fs.readFileSync(path.join(siteDir, 'blog', 'index.html'), 'utf8');
      const postHtml = fs.readFileSync(
        path.join(siteDir, 'blog', 'published', 'index.html'),
        'utf8'
      );
      const feedXml = fs.readFileSync(path.join(siteDir, 'feed.xml'), 'utf8');

      assert.ok(indexHtml.includes('Published Post'));
      assert.ok(!indexHtml.includes('Draft Post'));
      assert.ok(postHtml.includes('<p>Hello blog.</p>'));
      assert.ok(postHtml.includes('class="blog-proof"'));
      assert.ok(postHtml.includes('/blog/published/source.md'));
      assert.ok(
        fs.existsSync(path.join(siteDir, 'blog', 'published', 'source.md')),
        'source.md should be emitted alongside post'
      );
      assert.ok(feedXml.includes('<rss version="2.0"'));
      assert.ok(feedXml.includes('Published Post'));
    });
  });

  it('parses OpenTimestamps proofs, verifies post hashes, stamps/upgrades posts, and archives via Wayback', async () => {
    const encodeVarUint = (n) => {
      const bytes = [];
      let v = n;
      while (true) {
        let byte = v & 0x7f;
        v = Math.floor(v / 128);
        if (v > 0) byte |= 0x80;
        bytes.push(byte);
        if (v === 0) break;
      }
      return Buffer.from(bytes);
    };
    const encodeVarBytes = (buf) => Buffer.concat([encodeVarUint(buf.length), buf]);
    const buildOts = (digestHex, body, { version = 1, hashOp = 0x08 } = {}) =>
      Buffer.concat([
        OTS_HEADER_MAGIC,
        encodeVarUint(version),
        Buffer.from([hashOp]),
        Buffer.from(digestHex, 'hex'),
        body,
      ]);
    const pendingAttestation = (uri) => {
      const payload = encodeVarBytes(Buffer.from(uri, 'utf8'));
      return Buffer.concat([
        Buffer.from([0x00]),
        Buffer.from('83dfe30d2ef90c8e', 'hex'),
        encodeVarBytes(payload),
      ]);
    };
    const bitcoinAttestation = (height) => {
      const payload = encodeVarUint(height);
      return Buffer.concat([
        Buffer.from([0x00]),
        Buffer.from('0588960d73d71901', 'hex'),
        encodeVarBytes(payload),
      ]);
    };
    const unknownAttestation = () =>
      Buffer.concat([
        Buffer.from([0x00]),
        Buffer.from('0102030405060708', 'hex'),
        encodeVarBytes(Buffer.from([0x42])),
      ]);

    const mdContent = '---\ntitle: Proof Post\ndate: 2026-11-20\n---\n\nImmutable text.\n';
    const mdBuf = Buffer.from(mdContent, 'utf8');
    const digest = sha256Hex(mdBuf);
    assert.equal(sha256Hex(mdContent), digest);

    // Fork with append + sha256 -> bitcoin block, and prepend -> pending calendar, plus unknown
    const confirmedBody = Buffer.concat([
      Buffer.from([0xff, 0xf0]),
      encodeVarBytes(Buffer.from([0xaa, 0xbb])),
      Buffer.from([0x08]),
      bitcoinAttestation(872345),
      Buffer.from([0xff, 0xf1]),
      encodeVarBytes(Buffer.from([0xcc])),
      pendingAttestation('https://a.pool.opentimestamps.org'),
      unknownAttestation(),
    ]);
    const confirmedOts = buildOts(digest, confirmedBody);
    const parsedConfirmed = parseOtsProof(confirmedOts);
    assert.equal(parsedConfirmed.valid, true);
    assert.equal(parsedConfirmed.status, 'confirmed');
    assert.deepEqual(parsedConfirmed.bitcoinBlocks, [872345]);
    assert.deepEqual(parsedConfirmed.pendingCalendars, ['https://a.pool.opentimestamps.org']);

    const pendingOts = buildOts(digest, pendingAttestation('https://b.pool.opentimestamps.org'));
    const parsedPending = parseOtsProof(pendingOts);
    assert.equal(parsedPending.valid, true);
    assert.equal(parsedPending.status, 'pending');

    const unknownOts = buildOts(digest, unknownAttestation());
    assert.equal(parseOtsProof(unknownOts).status, 'unknown');

    // Error & edge cases
    assert.equal(parseOtsProof(Buffer.from('short')).valid, false);
    assert.equal(parseOtsProof(Buffer.alloc(64)).valid, false);
    assert.equal(
      parseOtsProof(buildOts(digest, pendingAttestation('https://a'), { version: 2 })).valid,
      false
    );
    assert.equal(
      parseOtsProof(buildOts(digest, pendingAttestation('https://a'), { hashOp: 0x99 })).valid,
      false
    );
    assert.equal(parseOtsProof(buildOts(digest, Buffer.from([0x99]))).valid, false);
    assert.equal(parseOtsProof(buildOts(digest, Buffer.alloc(0))).valid, false);

    // inspectPostTimestamp statuses
    assert.equal(inspectPostTimestamp(mdBuf, null).status, 'unverified');
    assert.equal(inspectPostTimestamp(mdBuf, confirmedOts).bitcoinBlock, 872345);
    assert.equal(inspectPostTimestamp(mdBuf, pendingOts).status, 'pending');
    assert.equal(inspectPostTimestamp(Buffer.from('edited'), confirmedOts).status, 'mismatch');
    assert.equal(inspectPostTimestamp(mdBuf, Buffer.from('bad')).status, 'mismatch');
    const sha1Ots = buildOts('a'.repeat(40), pendingAttestation('https://a'), { hashOp: 0x02 });
    assert.equal(inspectPostTimestamp(mdBuf, sha1Ots).status, 'mismatch');

    // End-to-end blog build + timestampBlogPosts + archiveBlogPosts in temp workspace
    await withTempDir('blog-ots-', async (tmpDir) => {
      const blogDir = path.join(tmpDir, 'content', 'blog');
      const siteDir = path.join(tmpDir, '_site');
      const reportsDir = path.join(tmpDir, '.ci-reports');
      fs.mkdirSync(blogDir, { recursive: true });
      fs.mkdirSync(siteDir, { recursive: true });
      fs.mkdirSync(reportsDir, { recursive: true });

      const confirmedPath = path.join(blogDir, '2026-11-20-confirmed.md');
      const pendingPath = path.join(blogDir, '2026-11-21-pending.md');
      const editedPath = path.join(blogDir, '2026-11-22-edited.md');
      const draftPath = path.join(blogDir, '2026-11-23-draft.md');

      const pendingMd = '---\ntitle: Pending Post\ndate: 2026-11-21\n---\n\nPending body.\n';
      const editedMd = '---\ntitle: Edited Post\ndate: 2026-11-22\n---\n\nEdited body.\n';
      const draftMd = '---\ntitle: Draft\ndate: 2026-11-23\ndraft: true\n---\n\nDraft.\n';

      fs.writeFileSync(confirmedPath, mdBuf);
      fs.writeFileSync(`${confirmedPath}.ots`, confirmedOts);
      fs.writeFileSync(pendingPath, pendingMd, 'utf8');
      fs.writeFileSync(
        `${pendingPath}.ots`,
        buildOts(sha256Hex(pendingMd), pendingAttestation('https://a.pool.opentimestamps.org'))
      );
      fs.writeFileSync(editedPath, editedMd, 'utf8');
      fs.writeFileSync(`${editedPath}.ots`, confirmedOts); // stale digest -> mismatch
      fs.writeFileSync(draftPath, draftMd, 'utf8');

      buildBlogPages({ rootDir: tmpDir, siteDir, reportsDir, resume });
      const confirmedHtml = fs.readFileSync(
        path.join(siteDir, 'blog', 'confirmed', 'index.html'),
        'utf8'
      );
      const pendingHtml = fs.readFileSync(
        path.join(siteDir, 'blog', 'pending', 'index.html'),
        'utf8'
      );
      const editedHtml = fs.readFileSync(
        path.join(siteDir, 'blog', 'edited', 'index.html'),
        'utf8'
      );

      assert.ok(confirmedHtml.includes('Bitcoin block #872345'));
      assert.ok(confirmedHtml.includes('/blog/confirmed/source.md.ots'));
      assert.ok(fs.existsSync(path.join(siteDir, 'blog', 'confirmed', 'source.md.ots')));
      assert.ok(pendingHtml.includes('pending Bitcoin confirmation'));
      assert.ok(!editedHtml.includes('/blog/edited/source.md.ots'));
      assert.ok(!fs.existsSync(path.join(siteDir, 'blog', 'edited', 'source.md.ots')));

      // Test timestampBlogPosts orchestration with mock ots runner
      const calls = [];
      const tsSummary = timestampBlogPosts({
        rootDir: tmpDir,
        execOts: (args) => {
          calls.push(args);
          if (args[0] === 'stamp') {
            const targetBuf = fs.readFileSync(args[1]);
            fs.writeFileSync(
              `${args[1]}.ots`,
              buildOts(
                sha256Hex(targetBuf),
                pendingAttestation('https://a.pool.opentimestamps.org')
              )
            );
          } else if (args[0] === 'upgrade') {
            fs.writeFileSync(`${args[1]}.bak`, Buffer.from('bak'));
            const mdForOts = fs.readFileSync(args[1].replace(/\.ots$/, ''));
            fs.writeFileSync(args[1], buildOts(sha256Hex(mdForOts), bitcoinAttestation(872400)));
          }
        },
      });

      assert.deepEqual(tsSummary.alreadyConfirmed, ['2026-11-20-confirmed.md']);
      assert.deepEqual(tsSummary.upgraded, ['2026-11-21-pending.md']);
      assert.deepEqual(tsSummary.stamped, ['2026-11-22-edited.md']);
      assert.equal(fs.existsSync(`${pendingPath}.ots.bak`), false);
      assert.equal(calls.length, 2);

      // Missing blog directory returns empty summary
      assert.deepEqual(timestampBlogPosts({ rootDir: path.join(tmpDir, 'missing') }), {
        stamped: [],
        upgraded: [],
        stillPending: [],
        alreadyConfirmed: [],
      });

      // Test archiveBlogPosts with mock fetch
      assert.equal(
        buildWaybackSaveUrl('https://guilhermevigneron.dev/blog/confirmed/'),
        'https://web.archive.org/save/https://guilhermevigneron.dev/blog/confirmed/'
      );
      let reqCount = 0;
      const archiveResults = await archiveBlogPosts({
        rootDir: tmpDir,
        resume,
        accessKey: 'acc',
        secretKey: 'sec',
        fetchImpl: async (url, opts) => {
          reqCount += 1;
          assert.ok(url.startsWith('https://web.archive.org/save/'));
          assert.equal(opts.headers.Authorization, 'LOW acc:sec');
          if (reqCount === 1) {
            return {
              ok: true,
              status: 200,
              headers: new Headers({ 'content-location': '/web/20261130/https://example.dev' }),
            };
          }
          if (reqCount === 2) {
            return { ok: false, status: 503, headers: new Headers() };
          }
          throw new Error('network timeout');
        },
      });
      assert.equal(archiveResults.length, 3);
      assert.equal(archiveResults[0].ok, true);
      assert.equal(
        archiveResults[0].snapshotUrl,
        'https://web.archive.org/web/20261130/https://example.dev'
      );
      assert.equal(archiveResults[1].ok, false);
      assert.equal(archiveResults[1].status, 503);
      assert.equal(archiveResults[2].ok, false);
      assert.equal(archiveResults[2].error, 'network timeout');
    });
  });

  it('covers frontmatter lists, quotes, code fences, blockquotes, ordered lists, horizontal rules, and empty/edge-case blog builds', () => {
    assert.deepEqual(parseFrontmatter('No frontmatter here'), {
      data: {},
      content: 'No frontmatter here',
    });
    assert.deepEqual(parseFrontmatter('---\ntitle: Unclosed'), {
      data: {},
      content: '---\ntitle: Unclosed',
    });

    const complexMd = `---
title: 'Quoted Title'
summary: "Double Quoted"
tags:
  - 'alpha'
  - "beta"
draft: true
# comment line
invalidline
---

# H1 Heading

***

> Blockquote line 1
> Blockquote line 2

1. First ordered
2. Second ordered

\`\`\`js
const x = 1 < 2 && 3 > 1;
\`\`\`

\`\`\`
plain code block
\`\`\`

Paragraph with **bold**, *italic*, [unsafe](javascript:alert(1)), and [internal](/blog/).
`;
    const parsed = parseFrontmatter(complexMd);
    assert.equal(parsed.data.title, 'Quoted Title');
    assert.equal(parsed.data.summary, 'Double Quoted');
    assert.deepEqual(parsed.data.tags, ['alpha', 'beta']);
    assert.equal(parsed.data.draft, true);
    assert.equal(estimateReadingTime(''), 1);

    const rendered = renderMarkdown(parsed.content);
    assert.ok(rendered.includes('<h2>H1 Heading</h2>'));
    assert.ok(rendered.includes('<hr>'));
    assert.ok(
      rendered.includes('<blockquote><p>Blockquote line 1 Blockquote line 2</p></blockquote>')
    );
    assert.ok(rendered.includes('<ol>\n<li>First ordered</li>\n<li>Second ordered</li>\n</ol>'));
    assert.ok(rendered.includes('<pre><code class="language-js">'));
    assert.ok(rendered.includes('<pre><code>plain code block</code></pre>'));
    assert.ok(rendered.includes('<strong>bold</strong>'));
    assert.ok(rendered.includes('<em>italic</em>'));
    assert.ok(rendered.includes('unsafe'));
    assert.ok(!rendered.includes('javascript:alert'));
    assert.ok(rendered.includes('<a href="/blog/">internal</a>'));

    // Unclosed code block and trailing blockquote/list
    const unclosedCode = renderMarkdown('```ts\nconst a = 1;');
    assert.ok(unclosedCode.includes('<pre><code class="language-ts">const a = 1;</code></pre>'));
    const trailingQuote = renderMarkdown('> trailing quote');
    assert.ok(trailingQuote.includes('<blockquote><p>trailing quote</p></blockquote>'));
    const trailingOl = renderMarkdown('1. trailing item');
    assert.ok(trailingOl.includes('<ol>\n<li>trailing item</li>\n</ol>'));

    // Empty-body frontmatter (no trailing newline after closing ---)
    const emptyBodyFm = parseFrontmatter('---\ntitle: Empty Body\ndraft: false\n---');
    assert.equal(emptyBodyFm.data.title, 'Empty Body');
    assert.equal(emptyBodyFm.data.draft, false);
    assert.equal(emptyBodyFm.content, '');

    // Balanced parentheses in URLs, formatted link labels, unclosed link, and *** hr after paragraph
    const edgeMd = renderMarkdown(
      'See [**Wiki** and `code`](https://en.wikipedia.org/wiki/Foo_(bar)) and [unclosed(url\n***\nAfter rule'
    );
    assert.ok(
      edgeMd.includes(
        '<a href="https://en.wikipedia.org/wiki/Foo_(bar)" target="_blank" rel="noopener noreferrer"><strong>Wiki</strong> and <code>code</code></a>'
      )
    );
    assert.ok(edgeMd.includes('[unclosed(url'));
    assert.ok(edgeMd.includes('<hr>\n<p>After rule</p>'));

    // Sitemap with blog posts
    const sitemapWithPosts = buildSitemapXml(
      { basics: { url: 'https://example.dev' }, meta: {} },
      {
        posts: [
          { slug: 'first-post', date: '2026-11-14' },
          { slug: 'undated-post', date: '' },
        ],
      }
    );
    assert.ok(sitemapWithPosts.includes('<loc>https://example.dev/blog/first-post/</loc>'));
    assert.ok(sitemapWithPosts.includes('<lastmod>2026-11-14</lastmod>'));
    assert.ok(sitemapWithPosts.includes('<loc>https://example.dev/blog/undated-post/</loc>'));

    withTempDir('blog-edge-', (tmpDir) => {
      // Missing content/blog directory
      assert.deepEqual(loadBlogPosts(tmpDir), []);
      const siteDir = path.join(tmpDir, '_site');
      const reportsDir = path.join(tmpDir, '.ci-reports');
      fs.mkdirSync(siteDir, { recursive: true });
      fs.mkdirSync(reportsDir, { recursive: true });
      fs.writeFileSync(
        path.join(reportsDir, 'asset-manifest.json'),
        JSON.stringify({
          themeInitUrl: '/assets/js/theme-init.1111.js',
          themeJsUrl: '/assets/js/theme.2222.js',
          subpageCssUrl: '/assets/css/subpage.3333.css',
        }),
        'utf8'
      );

      // Empty blog build
      buildBlogPages({ rootDir: tmpDir, siteDir, reportsDir, resume });
      const emptyIndex = fs.readFileSync(path.join(siteDir, 'blog', 'index.html'), 'utf8');
      assert.ok(emptyIndex.includes('No posts published yet.'));
      assert.ok(emptyIndex.includes('/assets/css/subpage.3333.css'));

      // Edge-case posts: medium title (<=70 chars but fullTitle >70), very long title (>70 chars), invalid date format, no summary, no tags
      const blogDir = path.join(tmpDir, 'content', 'blog');
      fs.mkdirSync(blogDir, { recursive: true });
      fs.writeFileSync(path.join(blogDir, 'ignore.txt'), 'not markdown', 'utf8');
      fs.writeFileSync(
        path.join(blogDir, 'medium-slug.md'),
        `---\ntitle: ${'B'.repeat(60)}\ndate: 2026-11-10\n---\n\nMedium title body.`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(blogDir, 'custom-slug.md'),
        `---\ntitle: ${'A'.repeat(80)}\ndate: invalid-date\n---\n\nBody text.`,
        'utf8'
      );
      const edgePosts = loadBlogPosts(tmpDir);
      assert.equal(edgePosts.length, 2);
      buildBlogPages({
        rootDir: tmpDir,
        siteDir,
        reportsDir,
        resume: {
          basics: { name: 'Author Name', url: 'https://example.com' },
          meta: {},
        },
      });
      const longTitleHtml = fs.readFileSync(
        path.join(siteDir, 'blog', 'custom-slug', 'index.html'),
        'utf8'
      );
      assert.ok(longTitleHtml.includes('invalid-da'));
    });
  });
});

describe('io.mjs, browser.mjs, check-performance.mjs, and sparse resume edge cases', () => {
  it('covers io.mjs file, JSON, timestamp, and async command helpers', async () => {
    withTempDir('io-helpers-', (tmpDir) => {
      const missingJson = path.join(tmpDir, 'missing.json');
      assert.equal(readJsonIfExists(missingJson), null);

      const badJson = path.join(tmpDir, 'bad.json');
      fs.writeFileSync(badJson, '{corrupt', 'utf8');
      assert.equal(readJsonIfExists(badJson), null);

      writeReportJson('sub/test.json', { ok: true }, tmpDir);
      const reportPath = path.join(tmpDir, 'sub', 'test.json');
      assert.deepEqual(readJsonIfExists(reportPath), { ok: true });

      assert.equal(getFileSizeBytes(missingJson), null);
      assert.ok(getFileSizeBytes(reportPath) > 0);

      assert.equal(getCombinedSizeBytes([reportPath, missingJson]), getFileSizeBytes(reportPath));
      assert.equal(getCombinedSizeBytes([missingJson]), null);

      assert.equal(
        toPathname('https://guilhermevigneron.dev/resume.pdf', '/fallback'),
        '/resume.pdf'
      );
      assert.equal(toPathname('/local/path', '/fallback'), '/local/path');
      assert.equal(toPathname('', '/fallback'), '/fallback');
      assert.equal(toPathname('http://[invalid', '/fallback'), '/fallback');
      assert.equal(normalizeBaseUrl('https://example.com///'), 'https://example.com');
      assert.equal(normalizeBaseUrl(''), '');

      const prevEpoch = process.env.SOURCE_DATE_EPOCH;
      try {
        process.env.SOURCE_DATE_EPOCH = '1700000000';
        assert.equal(resolveBuildTimestampMs(tmpDir), 1700000000 * 1000);
        assert.equal(resolveBuildYear({}, tmpDir), 2023);

        delete process.env.SOURCE_DATE_EPOCH;
        assert.equal(resolveBuildYear({ meta: { copyrightYear: 2028 } }, tmpDir), 2028);
        const fallbackTs = resolveBuildTimestampMs(tmpDir);
        assert.ok(Number.isFinite(fallbackTs) && fallbackTs > 0);
        const yearFromGit = resolveBuildYear({}, ROOT);
        assert.ok(yearFromGit >= 2020);
      } finally {
        if (prevEpoch === undefined) delete process.env.SOURCE_DATE_EPOCH;
        else process.env.SOURCE_DATE_EPOCH = prevEpoch;
      }
    });

    const okCmd = await runCommandAsync(process.execPath, ['-e', 'process.exit(0)']);
    assert.equal(okCmd.status, 0);

    const failCmd = await runCommandAsync(process.execPath, ['-e', 'process.exit(2)']);
    assert.equal(failCmd.status, 2);

    await assert.rejects(() => runCommandAsync('/nonexistent-binary-path-xyz', []));
  });

  it('covers browser.mjs executable detection, cleanup signals, static server wrapper, and local routing', async () => {
    const exe = findBrowserExecutable();
    assert.equal(typeof exe, 'string');

    await closeBrowserSafely(null);
    let closed = false;
    let killed = false;
    await closeBrowserSafely({
      process: () => ({
        exitCode: null,
        signalCode: null,
        kill() {
          killed = true;
        },
      }),
      async close() {
        closed = true;
      },
    });
    assert.equal(closed, true);
    assert.equal(killed, true);

    let killedOnError = false;
    await closeBrowserSafely({
      process: () => ({
        exitCode: null,
        signalCode: null,
        kill() {
          killedOnError = true;
        },
      }),
      async close() {
        throw new Error('close failed');
      },
    });
    assert.equal(killedOnError, true);

    const unregister = registerCleanupSignals(() => {});
    assert.equal(typeof unregister, 'function');
    unregister();

    await withTempDirAsync('browser-with-server-', async (tmpDir) => {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), '<h1>Server Wrap</h1>', 'utf8');
      const body = await withStaticServer(tmpDir, async ({ baseUrl }) => {
        const res = await fetch(`${baseUrl}/`);
        return res.text();
      });
      assert.equal(body, '<h1>Server Wrap</h1>');
    });

    let routeHandler = null;
    const mockPage = {
      async route(_pattern, handler) {
        routeHandler = handler;
      },
    };
    const blocked = [];
    await enforceLocalRouting(mockPage, 'http://127.0.0.1:4000', blocked, {
      'http://127.0.0.1:4000/__virtual__': { body: 'virtual-ok' },
    });

    const makeRoute = (url) => {
      let action = null;
      return {
        request: () => ({ url: () => url }),
        fulfill: (opts) => {
          action = opts.body;
          return action;
        },
        continue: () => {
          action = 'continue';
          return action;
        },
        abort: () => {
          action = 'abort';
          return action;
        },
        getAction: () => action,
      };
    };

    const rVirtual = makeRoute('http://127.0.0.1:4000/__virtual__');
    routeHandler(rVirtual);
    assert.equal(rVirtual.getAction(), 'virtual-ok');

    const rData = makeRoute('data:image/png;base64,AAAA');
    routeHandler(rData);
    assert.equal(rData.getAction(), 'continue');

    const rLocal = makeRoute('http://127.0.0.1:4000/assets/css/styles.css');
    routeHandler(rLocal);
    assert.equal(rLocal.getAction(), 'continue');

    const rExternal = makeRoute('https://evil.example.com/tracker.js');
    routeHandler(rExternal);
    assert.equal(rExternal.getAction(), 'abort');
    assert.deepEqual(blocked, ['https://evil.example.com/tracker.js']);

    const rInvalid = makeRoute('http://[invalid-url');
    routeHandler(rInvalid);
    assert.equal(rInvalid.getAction(), 'abort');
  });

  it('covers check-performance.mjs helpers, route interceptor, overflow measurement, and quality artifact verifier', async () => {
    await withTempDirAsync('perf-helpers-', async (tmpDir) => {
      const siteDir = path.join(tmpDir, '_site');
      const reportsDir = path.join(tmpDir, '.ci-reports');
      fs.mkdirSync(path.join(siteDir, 'assets', 'img'), { recursive: true });
      fs.mkdirSync(reportsDir, { recursive: true });

      assert.equal(readAssetManifest(tmpDir), null);
      fs.writeFileSync(path.join(reportsDir, 'asset-manifest.json'), '{bad', 'utf8');
      assert.equal(readAssetManifest(tmpDir), null);

      const validManifest = {
        screenCss: 'assets/css/styles.1234.css',
        avatarReplacements: { '/assets/img/profile.webp': '/assets/img/profile.abcd1234.webp' },
      };
      fs.writeFileSync(
        path.join(reportsDir, 'asset-manifest.json'),
        JSON.stringify(validManifest),
        'utf8'
      );
      assert.deepEqual(readAssetManifest(tmpDir), validManifest);

      assert.equal(resolveAvatarPath(null, 'assets/img/profile.webp'), 'assets/img/profile.webp');
      assert.equal(
        resolveAvatarPath(validManifest, 'assets/img/profile.webp'),
        '/assets/img/profile.abcd1234.webp'
      );

      const hashedAvatar = path.join(siteDir, 'assets', 'img', 'profile.abcd1234.webp');
      fs.writeFileSync(hashedAvatar, 'webp-bytes', 'utf8');
      assert.equal(fileSize(siteDir, '/assets/img/profile.abcd1234.webp'), 10);
      assert.throws(
        () => fileSize(siteDir, '/assets/img/missing.webp'),
        /Expected built asset missing/
      );
      assert.ok(brotliSize(siteDir, '/assets/img/profile.abcd1234.webp') > 0);

      let fontEvalCount = 0;
      await waitForFontsReady({
        async evaluate(fn) {
          fontEvalCount++;
          const prevDoc = globalThis.document;
          const prevSetTimeout = globalThis.setTimeout;
          globalThis.document = { fonts: { ready: Promise.resolve('ok') } };
          globalThis.setTimeout = () => 0;
          try {
            return await fn();
          } finally {
            globalThis.document = prevDoc;
            globalThis.setTimeout = prevSetTimeout;
          }
        },
      });
      assert.equal(fontEvalCount, 1);

      // Route interceptor with axeSource
      let handler = null;
      const blockedReqs = [];
      await attachRouteInterceptor(
        {
          async route(_pat, fn) {
            handler = fn;
          },
        },
        'http://127.0.0.1:4000',
        blockedReqs,
        'window.axe = {};'
      );

      let fulfilled = null;
      handler({
        request: () => ({ url: () => 'http://127.0.0.1:4000/__pw_axe__/axe.min.js' }),
        fulfill: (opts) => {
          fulfilled = opts;
        },
      });
      assert.equal(fulfilled.status, 200);
      assert.equal(fulfilled.body, 'window.axe = {};');

      let continued = false;
      handler({
        request: () => ({ url: () => 'blob:http://127.0.0.1:4000/123' }),
        continue: () => {
          continued = true;
        },
      });
      assert.equal(continued, true);

      continued = false;
      handler({
        request: () => ({ url: () => 'http://127.0.0.1:4000/index.html' }),
        continue: () => {
          continued = true;
        },
      });
      assert.equal(continued, true);

      let aborted = false;
      handler({
        request: () => ({ url: () => 'https://cdn.example.com/font.woff2' }),
        abort: () => {
          aborted = true;
        },
      });
      assert.equal(aborted, true);
      assert.equal(blockedReqs.length, 1);

      aborted = false;
      handler({
        request: () => ({ url: () => 'http://[invalid' }),
        abort: () => {
          aborted = true;
        },
      });
      assert.equal(aborted, true);

      // measureOverflowAtWidths mock page
      const overflowPage = {
        async goto() {},
        async setViewportSize() {},
        async evaluate() {
          return { scrollWidth: 320, clientWidth: 320 };
        },
      };
      const overflowRes = await measureOverflowAtWidths(
        overflowPage,
        'http://127.0.0.1:4000',
        '/',
        [320, 768]
      );
      assert.equal(overflowRes.length, 2);

      // verifyQualityReportArtifacts against local ephemeral server
      buildQualityPage({ rootDir: ROOT, siteDir, reportsDir, resume });
      await withStaticServer(siteDir, async ({ baseUrl }) => {
        const prevLychee = process.env.LYCHEE_STATUS;
        try {
          const reportFile = path.join(siteDir, 'quality', 'report.json');
          const rpt = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
          for (const g of rpt.gates) {
            g.status = g.id === 'link-integrity' ? 'pending' : 'pass';
          }
          fs.writeFileSync(reportFile, JSON.stringify(rpt), 'utf8');

          delete process.env.LYCHEE_STATUS;
          await verifyQualityReportArtifacts(siteDir, baseUrl);

          // Test LYCHEE_STATUS=success branch when all gates pass
          rpt.overallStatus = 'pass';
          for (const g of rpt.gates) g.status = 'pass';
          fs.writeFileSync(reportFile, JSON.stringify(rpt), 'utf8');
          process.env.LYCHEE_STATUS = 'success';
          await verifyQualityReportArtifacts(siteDir, baseUrl);
        } finally {
          if (prevLychee === undefined) delete process.env.LYCHEE_STATUS;
          else process.env.LYCHEE_STATUS = prevLychee;
        }
      });
    });
  });

  it('covers optional branches in evaluateAssetBudgets, evaluateVitalsBudgets, minifyHtml, validateHtmlFiles, sync-resume, site-config, ai-evals, and flaky-triage', async () => {
    const assets = makeValidAssetSizes();
    assets.commandMenuCssBytes = 2000;
    assets.blogCssBytes = 2000;
    assets.qualityHtmlBytes = 10000;
    assets.architectureHtmlBytes = 10000;
    assets.blogHtmlBytes = 10000;
    assets.avatarAvif168Bytes = 2000;
    assets.avatarAvif336Bytes = 3000;
    assets.avatarWebp168Bytes = 2000;
    assets.avatarWebp224Bytes = 3000;
    assets.avatarWebp336Bytes = 3500;
    evaluateAssetBudgets(assets);
    assert.throws(
      () => evaluateAssetBudgets({ ...assets, blogCssBytes: BUDGETS.blogCssMaxBytes + 1 }),
      /Blog CSS/
    );
    assert.throws(
      () => evaluateAssetBudgets({ ...assets, blogHtmlBytes: BUDGETS.blogHtmlMaxBytes + 1 }),
      /blog\/index\.html/
    );

    const vitals = {
      cls: 0,
      fcpMs: 500,
      lcpMs: 800,
      totalTransferBytes: 30000,
      eagerPanelLoaded: false,
      eagerCommandCssLoaded: false,
      domNodes: 200,
      maxLongTaskMs: 20,
    };
    evaluateVitalsBudgets(vitals, BUDGETS, [
      { route: '/', width: 320, scrollWidth: 320, clientWidth: 320 },
    ]);

    assert.throws(
      () =>
        evaluateVitalsBudgets(vitals, BUDGETS, [
          { route: '/', width: 320, scrollWidth: 340, clientWidth: 320 },
        ]),
      /Horizontal overflow/
    );

    // minifyHtml edge branches (CSS comments, unclosed comment, unclosed script tag)
    const cssWithComments = '<style>/* comment */ body { color: red; } /* unclosed</style>';
    assert.ok(minifyHtml(cssWithComments).includes('<style>body{color:red}</style>'));
    assert.ok(minifyHtml('<div><!-- unclosed comment').includes('<div>'));
    assert.ok(minifyHtml('<script>unclosed script').includes('<script>unclosed script'));
    assert.ok(minifyHtml('<script attr="unclosed').includes('<script attr="unclosed'));

    // validateHtmlFiles missing dir and empty dir branches
    await withTempDirAsync('html-val-edges-', async (tmpDir) => {
      await assert.rejects(
        () => validateHtmlFiles(path.join(tmpDir, 'nonexistent')),
        /does not exist/
      );
      await assert.rejects(() => validateHtmlFiles(tmpDir), /No HTML files found/);
    });

    // Sparse resume object branches across sync-resume.mjs and site-config.mjs
    const sparseResume = {
      basics: {
        name: 'SingleName',
        label: 'Engineer',
        url: 'invalid-url',
      },
      meta: {},
      work: [
        {
          name: 'Org',
          position: 'Dev',
          startDate: '2024',
          endDate: '2025-06',
          summary: 'Did work',
          highlights: ['Shipped feature'],
        },
      ],
      projects: [
        {
          name: 'ProjNoUrl',
          startDate: '2025',
          endDate: '2026',
          description: 'Desc',
          showInPrint: false,
        },
      ],
      education: [
        {},
        {
          institution: 'Uni',
          area: 'CS',
          studyType: 'BS',
          startDate: '2010',
          endDate: '2014',
        },
      ],
      publications: [
        {},
        {
          name: 'PubNoUrl',
          releaseDate: 'invalid',
        },
      ],
      awards: [
        {},
        {
          title: 'AwardNoDateOrAwarder',
        },
        {
          title: 'AwardInvalidDate',
          date: 'bad-date',
        },
      ],
      languages: [
        {
          language: 'Portuguese',
        },
      ],
    };

    const sparseHtml = buildCvContentHtml(sparseResume);
    assert.ok(sparseHtml.includes('SingleName'));
    assert.ok(sparseHtml.includes('ProjNoUrl'));
    assert.ok(sparseHtml.includes('PubNoUrl'));

    const sparseIndex = buildIndexHtml(sparseResume);
    assert.ok(sparseIndex.includes('#experience'));

    const bareIndex = buildIndexHtml({ basics: { name: 'Bare', label: 'Role' }, meta: {} });
    assert.ok(bareIndex.includes('#main-content'));

    const sparseLlms = buildLlmsTxt(sparseResume);
    assert.ok(sparseLlms.includes('# SingleName'));

    const sparseVcard = buildVCard(sparseResume);
    assert.ok(sparseVcard.includes('FN:SingleName'));

    const sparseJsonLd = buildJsonLd(sparseResume);
    assert.equal(sparseJsonLd['@graph'][0].name, 'SingleName');

    const sparseMeta = buildIndexMeta(sparseResume);
    assert.ok(sparseMeta.includes('SingleName'));

    assert.equal(computeYearsOfExperience({}), null);
    assert.equal(getRepoUrl({}), '');
    assert.equal(getSiteEndpoints({}).resumePdfPath, '/resume.pdf');
    assert.ok(
      buildResumeEvidence({ ...sparseResume, basics: { name: 'N', summary: 'Sum' } }).length > 0
    );
    assert.ok(buildResumeEvidence({}).length === 0);
    assert.equal(buildCommandMenuConfig({}).host, '');

    // evaluateAiReadiness fallback when neither llmsTxt nor resume has matching facts
    const emptyEval = evaluateAiReadiness({
      resume: null,
      llmsTxt: '',
      queries: [
        {
          id: 'no-hit',
          category: 'None',
          query: 'nonexistent query xyz',
          expectedSection: 'about',
          expectedToken: 'xyz',
        },
      ],
    });
    assert.equal(emptyEval.totalQueries, 1);
    assert.equal(emptyEval.passAt1Rate, 0);
    assert.equal(emptyEval.results[0].topCitation, null);

    // classifyFailureCluster fallback branch for unknown error signature
    const unknownDiag = classifyFailureCluster({
      signature: 'completely unknown custom error message',
      retryPassed: false,
    });
    assert.equal(unknownDiag.classification, 'deterministic_regression');

    const unknownFlakyDiag = classifyFailureCluster({
      signature: 'completely unknown custom error message',
      retryPassed: true,
    });
    assert.equal(unknownFlakyDiag.classification, 'deterministic_regression');
  });
});

describe('WebMCP tools, registration, evaluator, and origin-trial metadata', () => {
  it('renders optional origin-trial meta tags cleanly, validates HTML5 output, and enforces sync parity', async () => {
    assert.equal(renderOriginTrialMeta(null), '');
    assert.equal(renderOriginTrialMeta(''), '');
    assert.equal(renderOriginTrialMeta('   '), '');
    assert.equal(
      renderOriginTrialMeta('  tok"<tag>  '),
      '<meta http-equiv="origin-trial" content="tok&quot;&lt;tag&gt;">'
    );

    assert.equal(buildIndexMeta(resume).includes('origin-trial'), false);

    const tokenResume = structuredClone(resume);
    tokenResume.meta.webmcpOriginTrialToken = 'trial-token-xyz-123';
    const tokenIndex = buildIndexHtml(tokenResume, { rootDir: ROOT });
    const token404 = build404Html(tokenResume);
    assert.ok(
      tokenIndex.includes('<meta http-equiv="origin-trial" content="trial-token-xyz-123">')
    );
    assert.ok(token404.includes('<meta http-equiv="origin-trial" content="trial-token-xyz-123">'));

    const htmlvalidate = new HtmlValidate({ extends: ['html-validate:recommended'] });
    const idxReport = await htmlvalidate.validateString(tokenIndex);
    const err404Report = await htmlvalidate.validateString(token404);
    assert.equal(idxReport.valid, true);
    assert.equal(idxReport.errorCount, 0);
    assert.equal(idxReport.warningCount, 0);
    assert.equal(err404Report.valid, true);
    assert.equal(err404Report.errorCount, 0);
    assert.equal(err404Report.warningCount, 0);

    const badTokenType = structuredClone(resume);
    badTokenType.meta.webmcpOriginTrialToken = 12345;
    assert.throws(
      () => validateResumeSchema(badTokenType),
      /meta\.webmcpOriginTrialToken must be a string/
    );

    const base = makeValidRepoInputs();
    const unexpectedOriginTrialHtml = base.indexHtml.replace(
      '</head>',
      '    <meta http-equiv="origin-trial" content="unexpected">\n</head>'
    );
    assert.throws(
      () => validateSyncState({ ...base, indexHtml: unexpectedOriginTrialHtml }),
      /index\.html origin-trial meta tag mismatch/
    );

    assert.throws(
      () =>
        validateSyncState({
          ...base,
          resume: tokenResume,
          indexHtml: tokenIndex,
        }),
      /404\.html origin-trial meta tag mismatch/
    );

    const tokenChecks = validateSyncState({
      ...base,
      resume: tokenResume,
      indexHtml: tokenIndex,
      notFoundHtml: token404,
    });
    assert.ok(tokenChecks.every((c) => c.passed));
  });

  it('implements read-only WebMCP tools with caching, truncation, fallback, validation, and AbortSignal handling', async () => {
    assert.equal(WEBMCP_TOOL_NAMES.length, 6);
    assert.ok(RESUME_SECTIONS.includes('endpoints'));
    assert.deepEqual(THEME_MODES, ['light', 'dark', 'toggle']);

    const bytesDefault = serializeSizeBytes({ ok: true, label: 'abc' });
    assert.ok(bytesDefault > 0);
    const origTextEncoder = globalThis.TextEncoder;
    try {
      globalThis.TextEncoder = undefined;
      assert.equal(serializeSizeBytes({ ok: true }), JSON.stringify({ ok: true }).length);
    } finally {
      globalThis.TextEncoder = origTextEncoder;
    }

    const llmsTxt = fs.readFileSync(path.join(ROOT, 'llms.txt'), 'utf8');
    const siteConfig = toCompactSiteConfig(resume);
    const longTitle = `${'Extremely verbose distributed CI automation highlight '.repeat(6)}end`;
    const hugeLlms = [
      '## Experience',
      '- Principal Engineer at HugeCorp (2025), Austin',
      ...Array.from(
        { length: 10 },
        (_, i) => `  - Item ${i}: ${longTitle} kubernetes playwright azure`
      ),
    ].join('\n');

    let llmsFetchCalls = 0;
    let resumeFetchCalls = 0;
    let throwAbortOnFetch = false;
    let returnStatuslessError = false;
    let telemetryPayload = {
      overallStatus: 'pass',
      generatedAt: '2026-11-15T00:00:00.000Z',
      gates: [{ id: 'webmcp-contract', status: 'pass' }],
      aiEvaluation: { passed: true, passAt1Rate: 1, groundednessRate: 1 },
      flakyTriage: { passed: true, classificationAccuracy: 1, falseFlakeSuppressions: 0 },
      webmcpEvaluation: { passed: true, toolCount: 6, contractPassCount: 6 },
    };
    let activeLlms = llmsTxt;
    let onHome = true;

    const tools = createWebMcpTools({
      siteConfig,
      env: {
        getSectionElement: (id) => (onHome && id === 'about' ? { id } : null),
        async fetch(url) {
          if (throwAbortOnFetch) {
            const err = new Error('aborted');
            err.name = 'AbortError';
            throw err;
          }
          if (returnStatuslessError) {
            return { ok: false };
          }
          if (url === siteConfig.ep[7]) {
            llmsFetchCalls += 1;
            return {
              ok: true,
              async text() {
                return activeLlms;
              },
            };
          }
          if (url === siteConfig.ep[1]) {
            resumeFetchCalls += 1;
            return {
              ok: true,
              async json() {
                return resume;
              },
            };
          }
          if (url === siteConfig.ep[6]) {
            return {
              ok: true,
              async json() {
                return telemetryPayload;
              },
            };
          }
          return { ok: false, status: 404 };
        },
      },
    });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    // search_resume invalid inputs
    const shortQ = await byName.search_resume.execute({ query: 'a' }, {});
    assert.equal(shortQ.ok, false);
    assert.equal(shortQ.error.code, 'INVALID_INPUT');
    const longQ = await byName.search_resume.execute({ query: 'x'.repeat(201) }, {});
    assert.equal(longQ.error.code, 'INVALID_INPUT');
    const badLimit = await byName.search_resume.execute({ query: 'Azure', limit: 11 }, {});
    assert.equal(badLimit.error.code, 'INVALID_INPUT');

    // search_resume caches /llms.txt and handles home vs subpage hrefs
    const s1 = await byName.search_resume.execute({ query: 'Azure DevOps CI/CD', limit: 3 }, {});
    assert.equal(s1.ok, true);
    assert.equal(s1.source, 'llms.txt');
    assert.equal(s1.matches[0].href, '#experience');
    onHome = false;
    const s2 = await byName.search_resume.execute({ query: 'StickyMinds flaky' }, {});
    assert.equal(s2.ok, true);
    assert.equal(s2.matches[0].href, '/#publications');
    assert.equal(llmsFetchCalls, 1);

    // Huge payload shrinks matches within MAX_SEARCH_OUTPUT_BYTES & truncates long titles
    activeLlms = hugeLlms;
    const freshHugeTool = createWebMcpTools({
      siteConfig,
      env: {
        getSectionElement: () => null,
        async fetch() {
          return {
            ok: true,
            async text() {
              return activeLlms;
            },
          };
        },
      },
    }).find((t) => t.name === 'search_resume');
    const shrunk = await freshHugeTool.execute({ query: 'kubernetes playwright', limit: 10 }, {});
    assert.equal(shrunk.ok, true);
    assert.ok(shrunk.count < 10);
    assert.ok(shrunk.matches[0].title.endsWith('…'));

    // search_resume fallback to site-config on fetch error, both with and without about section
    const fallbackTools = createWebMcpTools({
      siteConfig: { ...siteConfig, sections: [['experience', 'Experience', 'work']] },
      env: { fetch: null },
    });
    const fbSearch = await fallbackTools[0].execute({ query: 'GitHub' }, {});
    assert.equal(fbSearch.ok, true);
    assert.equal(fbSearch.source, 'site-config');

    // search_resume fallback handles sparse config with about section and AbortError rethrow
    const abortAc = new AbortController();
    abortAc.abort();
    await assert.rejects(
      () => byName.search_resume.execute({ query: 'Azure' }, { signal: abortAc.signal }),
      { name: 'AbortError' }
    );
    const abortingSearchTool = createWebMcpTools({
      siteConfig,
      env: {
        async fetch() {
          const e = new Error('network abort');
          e.name = 'AbortError';
          throw e;
        },
      },
    })[0];
    await assert.rejects(() => abortingSearchTool.execute({ query: 'Azure' }, {}), {
      name: 'AbortError',
    });

    // get_resume_section across all supported sections + endpoints + sparse data
    const badSec = await byName.get_resume_section.execute({ section: 'unknown' }, {});
    assert.equal(badSec.ok, false);
    assert.equal(badSec.error.code, 'INVALID_INPUT');

    const epRes = await byName.get_resume_section.execute({ section: 'endpoints' }, {});
    assert.equal(epRes.ok, true);
    assert.equal(epRes.data.rssFeed, 'https://guilhermevigneron.dev/feed.xml');
    assert.equal(resumeFetchCalls, 0);

    for (const sec of ['basics', 'work', 'projects', 'skills', 'publications', 'awards']) {
      const res = await byName.get_resume_section.execute({ section: sec }, {});
      assert.equal(res.ok, true);
      assert.ok(res.data);
    }
    assert.equal(resumeFetchCalls, 1);

    const sparseEndpoints = createWebMcpTools({ siteConfig: {}, env: {} })[1];
    const sparseEp = await sparseEndpoints.execute({ section: 'endpoints' }, {});
    assert.equal(sparseEp.data.siteUrl, '/');
    assert.equal(sparseEp.data.resumePdf, '/resume.pdf');

    const sparseSectionTool = createWebMcpTools({
      siteConfig,
      env: {
        async fetch() {
          return {
            ok: true,
            async json() {
              return { projects: [{ name: 'P' }] };
            },
          };
        },
      },
    })[1];
    const sparseBasics = await sparseSectionTool.execute({ section: 'basics' }, {});
    assert.equal(sparseBasics.data.name, '');
    const sparseProjects = await sparseSectionTool.execute({ section: 'projects' }, {});
    assert.equal(sparseProjects.data[0].subtitle, '');
    const sparseAwards = await sparseSectionTool.execute({ section: 'awards' }, {});
    assert.deepEqual(sparseAwards.data, []);

    const failingFetchTool = createWebMcpTools({
      siteConfig,
      env: {
        async fetch() {
          return returnStatuslessError ? { ok: false } : { ok: false, status: 503 };
        },
      },
    });
    returnStatuslessError = true;
    const failedResume = await failingFetchTool[1].execute({ section: 'work' }, {});
    assert.equal(failedResume.ok, false);
    assert.equal(failedResume.error.code, 'FETCH_FAILED');
    returnStatuslessError = false;

    // get_quality_telemetry success, sparse shape, failure, and AbortError rethrow
    const qtOk = await byName.get_quality_telemetry.execute({}, {});
    assert.equal(qtOk.ok, true);
    assert.equal(qtOk.overallStatus, 'pass');
    assert.equal(qtOk.gateCount, 1);
    assert.equal(qtOk.webmcpEvaluation.passed, true);

    telemetryPayload = null;
    const qtSparse = await byName.get_quality_telemetry.execute({}, {});
    assert.equal(qtSparse.ok, true);
    assert.equal(qtSparse.overallStatus, 'unknown');
    assert.equal(qtSparse.aiEvaluation, null);

    throwAbortOnFetch = true;
    await assert.rejects(() => byName.get_quality_telemetry.execute({}, {}), {
      name: 'AbortError',
    });
    await assert.rejects(
      () =>
        createWebMcpTools({
          siteConfig,
          env: {
            async fetch() {
              const e = new Error('abort');
              e.name = 'AbortError';
              throw e;
            },
          },
        })[1].execute({ section: 'work' }, {}),
      { name: 'AbortError' }
    );
    throwAbortOnFetch = false;

    const qtFail = await failingFetchTool[2].execute({}, {});
    assert.equal(qtFail.ok, false);
    assert.equal(qtFail.error.code, 'FETCH_FAILED');
  });

  it('implements interactive WebMCP tools, Atomic AbortController registration, rollback, and pagehide cleanup', async () => {
    const scrolled = [];
    const themed = [];
    let currentTheme;
    let menuOpen = true;
    let openMenuImpl = async (q) => (q ? 2 : 10);

    const tools = createWebMcpTools({
      siteConfig: { toggleEvent: 'theme-toggle-request', sections: [] },
      env: {
        getSectionElement: (id) => (id === 'about' ? { id } : null),
        scrollToSection: (target, hash) => scrolled.push({ target, hash }),
        dispatchTheme: (evt, mode) => themed.push({ evt, mode }),
        getActiveTheme: () => currentTheme,
        openCommandMenu: (q) => openMenuImpl(q),
        isCommandMenuOpen: () => menuOpen,
        nextFrame: async () => {},
      },
    });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    // navigate_to_section
    assert.equal(
      (await byName.navigate_to_section.execute({ section: 'missing' }, {})).error.code,
      'INVALID_INPUT'
    );
    const navHome = await byName.navigate_to_section.execute({ section: 'about' }, {});
    assert.equal(navHome.ok, true);
    assert.equal(navHome.navigated, true);
    assert.equal(scrolled[0].hash, '#about');

    const navSub = await byName.navigate_to_section.execute({ section: 'projects' }, {});
    assert.equal(navSub.ok, true);
    assert.equal(navSub.requiresNavigation, true);
    assert.equal(navSub.url, '/#projects');

    // set_theme
    assert.equal(
      (await byName.set_theme.execute({ theme: 'sepia' }, {})).error.code,
      'INVALID_INPUT'
    );
    const themeFallback = await byName.set_theme.execute({ theme: 'dark' }, {});
    assert.equal(themeFallback.ok, true);
    assert.equal(themeFallback.theme, 'light');
    currentTheme = 'dark';
    const themeToggle = await byName.set_theme.execute({ theme: 'toggle' }, {});
    assert.equal(themeToggle.theme, 'dark');
    assert.equal(themed.length, 2);

    // open_command_menu
    assert.equal(
      (await byName.open_command_menu.execute({ query: 123 }, {})).error.code,
      'INVALID_INPUT'
    );
    assert.equal(
      (await byName.open_command_menu.execute({ query: 'x'.repeat(101) }, {})).error.code,
      'INVALID_INPUT'
    );
    const menuOk = await byName.open_command_menu.execute({ query: 'Azure' }, {});
    assert.equal(menuOk.ok, true);
    assert.equal(menuOk.open, true);
    assert.equal(menuOk.visibleItems, 2);

    openMenuImpl = async () => undefined;
    menuOpen = false;
    const menuEmpty = await byName.open_command_menu.execute({}, {});
    assert.equal(menuEmpty.ok, true);
    assert.equal(menuEmpty.open, false);
    assert.equal(menuEmpty.visibleItems, null);

    openMenuImpl = async () => {
      throw new Error('panel import failed');
    };
    const menuErr = await byName.open_command_menu.execute({ query: '' }, {});
    assert.equal(menuErr.ok, false);
    assert.equal(menuErr.error.code, 'OPEN_FAILED');

    openMenuImpl = async () => {
      const e = new Error('abort open');
      e.name = 'AbortError';
      throw e;
    };
    await assert.rejects(() => byName.open_command_menu.execute({}, {}), { name: 'AbortError' });

    const unavailableTools = createWebMcpTools({ siteConfig: {}, env: {} });
    const unavailRes = await unavailableTools[5].execute({}, {});
    assert.equal(unavailRes.error.code, 'UNAVAILABLE');

    // registerWebMcpTools
    await assert.rejects(() => registerWebMcpTools(null, tools), /unavailable/);

    const listeners = {};
    const mockTarget = {
      addEventListener(name, fn) {
        listeners[name] = fn;
      },
    };
    const registered = [];
    const handle = await registerWebMcpTools(
      {
        registerTool(tool, opts) {
          registered.push({ name: tool.name, signal: opts.signal });
        },
      },
      tools,
      { lifecycleTarget: mockTarget }
    );
    assert.equal(handle.count, 6);
    assert.equal(registered.length, 6);
    assert.equal(registered[0].signal.aborted, false);
    listeners.pagehide();
    assert.equal(registered[0].signal.aborted, true);
    handle.cleanup();
    assert.equal(handle.controller.signal.aborted, true);

    let failCount = 0;
    let capturedRollbackSignal = null;
    await assert.rejects(
      () =>
        registerWebMcpTools(
          {
            registerTool(_tool, opts) {
              capturedRollbackSignal = opts.signal;
              failCount += 1;
              if (failCount === 3) {
                throw new Error('duplicate tool');
              }
            },
          },
          tools
        ),
      /duplicate tool/
    );
    assert.equal(capturedRollbackSignal.aborted, true);
  });

  it('evaluates WebMCP contracts, byte budgets, annotations, and JSON Schemas deterministically', () => {
    const llmsTxt = fs.readFileSync(path.join(ROOT, 'llms.txt'), 'utf8');
    const passEval = evaluateWebmcpReadiness({
      resume,
      llmsTxt,
      webmcpJsBytes: 4200,
    });
    assert.equal(passEval.passed, true);
    assert.equal(passEval.toolCount, EXPECTED_WEBMCP_TOOLS.length);
    assert.equal(passEval.contractPassCount, EXPECTED_WEBMCP_TOOLS.length);
    assert.equal(passEval.readOnlyToolCount, 3);
    assert.equal(passEval.interactiveToolCount, 3);
    assert.ok(passEval.maxDescriptionLength > 0 && passEval.maxDescriptionLength <= 500);
    assert.equal(passEval.withinByteBudget, true);

    const overBudget = evaluateWebmcpReadiness({
      resume,
      llmsTxt,
      webmcpJsBytes: MAX_WEBMCP_JS_BYTES + 1,
    });
    assert.equal(overBudget.withinByteBudget, false);
    assert.equal(overBudget.passed, false);

    const zeroBudget = evaluateWebmcpReadiness({
      resume,
      llmsTxt,
      webmcpJsBytes: 0,
    });
    assert.equal(zeroBudget.withinByteBudget, false);
    assert.equal(zeroBudget.passed, false);

    const noResume = evaluateWebmcpReadiness({ resume: null, llmsTxt: '' });
    assert.equal(noResume.passed, false);
    assert.equal(noResume.hasLlmsEvidence, false);

    const badToolsEval = evaluateWebmcpReadiness({
      resume,
      llmsTxt,
      toolsOverride: [
        {
          name: 'bad tool!',
          title: '',
          description: '',
          annotations: { readOnlyHint: true, consequentialHint: true, untrustedContentHint: true },
          execute: null,
          inputSchema: null,
        },
        {
          name: 'search_resume',
          title: 'Search',
          description: 'x'.repeat(501),
          annotations: {
            readOnlyHint: false,
            consequentialHint: false,
            untrustedContentHint: false,
          },
          execute: async () => {},
          inputSchema: {
            type: 'object',
            additionalProperties: true,
            properties: null,
          },
        },
        {
          name: 'set_theme',
          title: 'Theme',
          description: 'Switch theme.',
          annotations: {
            readOnlyHint: false,
            consequentialHint: false,
            untrustedContentHint: false,
          },
          execute: async () => {},
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              broken: null,
              theme: { type: 'string', description: '', enum: [] },
            },
            required: ['missingProp'],
          },
        },
      ],
    });
    assert.equal(badToolsEval.passed, false);
    assert.equal(badToolsEval.contractPassCount, 0);
    assert.ok(badToolsEval.tools[0].issues.includes('invalid or unexpected tool name'));
    assert.ok(badToolsEval.tools[0].issues.includes('missing title'));
    assert.ok(badToolsEval.tools[0].issues.includes('execute must be a function'));
    assert.ok(
      badToolsEval.tools[1].issues.includes('inputSchema.additionalProperties must be false')
    );
    assert.ok(badToolsEval.tools[1].issues.includes('inputSchema.properties must be an object'));
    assert.ok(badToolsEval.tools[2].issues.includes('property "broken" invalid or missing type'));
    assert.ok(
      badToolsEval.tools[2].issues.includes('property "theme" description must be 1..150 chars')
    );
    assert.ok(
      badToolsEval.tools[2].issues.includes('property "theme" enum must be a non-empty array')
    );
    assert.ok(
      badToolsEval.tools[2].issues.includes(
        'required property "missingProp" missing from properties'
      )
    );
  });
});
