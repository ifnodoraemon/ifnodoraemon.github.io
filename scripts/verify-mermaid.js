#!/usr/bin/env node
/**
 * Verify Mermaid Diagrams
 *
 * Scans all markdown files in content/{zh,en}/articles/*.md,
 * extracts every ```mermaid code block, and validates its syntax
 * using the official Mermaid AST parser.
 *
 * Exits with code 0 on success, code 1 on failure.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import DOMPurify from 'dompurify';
DOMPurify.addHook = () => {};
DOMPurify.sanitize = (s) => s;

import mermaid from 'mermaid';
mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'loose'
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const contentDirs = [
  path.join(ROOT, 'content', 'zh', 'articles'),
  path.join(ROOT, 'content', 'en', 'articles')
];

let totalFiles = 0;
let totalDiagrams = 0;
const failures = [];

async function verifyAllMermaid() {
  console.log('🔍 Starting Automated Mermaid Syntax Verification...\n');

  for (const dir of contentDirs) {
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.md'));

    for (const file of files) {
      totalFiles++;
      const fullPath = path.join(dir, file);
      const relPath = path.relative(ROOT, fullPath);
      const content = fs.readFileSync(fullPath, 'utf-8');

      const lines = content.split('\n');
      let inMermaid = false;
      let startLine = 0;
      let blockLines = [];
      let diagramIndex = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.trim().startsWith('```mermaid')) {
          inMermaid = true;
          startLine = i + 1;
          blockLines = [];
        } else if (inMermaid && line.trim() === '```') {
          inMermaid = false;
          diagramIndex++;
          totalDiagrams++;
          const code = blockLines.join('\n').trim();

          // Detect unescaped HTML-like tags (e.g. <EOS>, <pad>) that break browser DOM parsing
          const htmlTags = code.match(/<[a-zA-Z][^>]*>/g) || [];
          const allowedTags = new Set(['<br/>', '<br>', '<b>', '</b>', '<i>', '</i>', '<strong>', '</strong>', '<em>', '</em>', '<sub>', '</sub>', '<sup>', '</sup>']);
          const forbiddenTags = htmlTags.filter(t => !allowedTags.has(t.toLowerCase()));

          if (forbiddenTags.length > 0) {
            failures.push({
              file: relPath,
              line: startLine,
              diagramIndex,
              error: `Unescaped HTML tag(s) ${JSON.stringify(forbiddenTags)} detected! Browser DOM parsing treats these as HTML elements, causing 'Syntax error in text' in client-side Mermaid. Use [TAG] or &lt;TAG&gt; instead.`,
              snippet: code.slice(0, 160) + (code.length > 160 ? '...' : '')
            });
            continue;
          }

          // Detect HTML-entity-encoded tag names (&lt;eos&gt;, &lt;think&gt;) that Mermaid entityDecode + DOMPurify strip silently
          const entityTags = code.match(/&lt;\/?[a-zA-Z][^&]*?&gt;/g) || [];
          if (entityTags.length > 0) {
            failures.push({
              file: relPath,
              line: startLine,
              diagramIndex,
              error: `Entity-encoded HTML tag(s) ${JSON.stringify(entityTags)} detected! Mermaid entityDecode turns these into tags that DOMPurify strips. Use [TAG] instead.`,
              snippet: code.slice(0, 160) + (code.length > 160 ? '...' : '')
            });
            continue;
          }

          // Detect literal \n escape sequences which render as raw "\n" text instead of line breaks
          if (code.includes('\\n')) {
            failures.push({
              file: relPath,
              line: startLine,
              diagramIndex,
              error: 'Literal "\\n" detected inside Mermaid block! Use <br/> for line breaks in Mermaid labels.',
              snippet: code.slice(0, 160) + (code.length > 160 ? '...' : '')
            });
            continue;
          }

          // Detect light background fills without explicit dark text color
          const badLightFills = code
            .split('\n')
            .map(l => l.trim())
            .filter(l => /fill:\s*(?:#[defDEF][0-9a-fA-F]{5}\b|#[defDEF][0-9a-fA-F]{2}\b|(?:white|#fff)\b)/i.test(l) && !/\bcolor:/i.test(l));
          if (badLightFills.length > 0) {
            failures.push({
              file: relPath,
              line: startLine,
              diagramIndex,
              error: `Light background fill without explicit text color detected: ${JSON.stringify(badLightFills)}. Set dark-theme fills or explicit color:#... for contrast.`,
              snippet: code.slice(0, 160) + (code.length > 160 ? '...' : '')
            });
            continue;
          }

          try {
            await mermaid.parse(code);
          } catch (err) {
            failures.push({
              file: relPath,
              line: startLine,
              diagramIndex,
              error: err.message || String(err),
              snippet: code.slice(0, 160) + (code.length > 160 ? '...' : '')
            });
          }
        } else if (inMermaid) {
          blockLines.push(line);
        }
      }
    }
  }

  console.log(`📊 Mermaid Audit Summary:`);
  console.log(`   Articles Scanned:  ${totalFiles}`);
  console.log(`   Diagrams Verified: ${totalDiagrams}`);
  console.log(`   Passed:            ${totalDiagrams - failures.length}`);
  console.log(`   Failed:            ${failures.length}\n`);

  if (failures.length > 0) {
    console.error('❌ Mermaid Syntax Verification FAILED:\n');
    failures.forEach((f, idx) => {
      console.error(`[${idx + 1}] File: ${f.file} (Line ${f.line}, Diagram #${f.diagramIndex})`);
      console.error(`    Error: ${f.error}`);
      console.error(`    Snippet:\n${f.snippet.split('\n').map(l => '      ' + l).join('\n')}\n`);
    });
    process.exit(1);
  }

  console.log('✅ All Mermaid diagrams passed syntax verification!\n');
}

verifyAllMermaid();
