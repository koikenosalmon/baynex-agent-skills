#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDesignReviewMcpServer,
  serveDesignReviewMcp,
} from './design-review.mjs';

const USAGE = [
  'Usage: design-review-mcp.mjs [--endpoint <url>]',
  '',
  'Standalone zero-dependency stdio MCP server exposing only:',
  '  - review_design (accepts local imagePaths / imageFiles, inline images, mediaIds, code, diff)',
  '  - list_design_reviews',
  '',
  'Credentials are read from environment variables or ~/.config/baynex/work-exec.env (chmod 600):',
  '  BAYNEX_MCP_ENDPOINT, BAYNEX_WORK_EXEC_TOKEN (or BAYNEX_MCP_TOKEN),',
  '  CLOUDFLARE_ACCESS_CLIENT_ID, CLOUDFLARE_ACCESS_CLIENT_SECRET',
].join('\n');

export function parseDesignReviewMcpArgs(argv) {
  let endpoint = '';
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') help = true;
    else if (token === '--endpoint') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --endpoint');
      endpoint = argv[++i];
    } else if (token.startsWith('--endpoint=')) {
      endpoint = token.slice('--endpoint='.length);
    } else {
      throw new Error(`Unknown option: ${token}`);
    }
  }
  return { endpoint, help };
}

function isCliEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isCliEntrypoint(import.meta.url)) {
  try {
    const { endpoint, help } = parseDesignReviewMcpArgs(process.argv.slice(2));
    if (help) {
      console.log(USAGE);
      process.exitCode = 0;
    } else {
      const server = createDesignReviewMcpServer({
        env: process.env,
        endpoint,
      });
      await serveDesignReviewMcp(server, process.stdin, process.stdout);
    }
  } catch (error) {
    console.error(`design-review-mcp: ${error.message}`);
    process.exitCode = 2;
  }
}
