import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { isGitFolder } from '../../twin/impact/sourceFiles.js';
import { logger } from '../../utils/logger.js';

/** The whole body, counted while it is read: the length a server announces may be missing or wrong. */
async function readAtMost(response, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error(`The archive is larger than ${maxBytes} bytes.`), { isTooLarge: true });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export class GithubArchiveExtractor {
  static maxDownloadBytes = 300 * 1024 ** 2;
  /** For all the addresses that are tried together. */
  static downloadTimeMs = 2 * 60_000;

  /**
   * Unpacks within limits that are checked from the headers, before anything is written. adm-zip writes only plain files
   * and folders, also for an entry that is a link, and nothing outside the destination.
   */
  static unpack(zipPath, destinationPath, { maxBytes = 1024 ** 3, maxEntries = 200_000 } = {}) {
    const zip = new AdmZip(zipPath, { maxSize: maxBytes });
    if (zip.getEntryCount() > maxEntries) throw new Error(`The archive holds more than ${maxEntries} entries.`);
    // A repository holds no Git folder. One from an archive would be obeyed as if this server had made it.
    if (zip.getEntries().some((entry) => entry.entryName.split(/[\\/]/).some(isGitFolder))) throw new Error('The archive holds a Git folder.');
    zip.extractAllTo(destinationPath, true);
  }

  static async downloadAndExtractArchive(
    owner,
    repo,
    destinationPath,
    token
  ) {
    const startTime = Date.now();
    const cleanOwner = owner.trim();
    const cleanRepo = repo.trim().replace(/\.git$/i, '');

    logger.info(`[GithubArchiveExtractor] Initiating archive download fallback for ${cleanOwner}/${cleanRepo}...`);

    const headers = {
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'DevMind-OS-Engine',
    };

    if (token && token.trim().length > 0) {
      headers['Authorization'] = `token ${token.trim()}`;
    }

    // Download URL Strategies
    const archiveUrls = [
      `https://api.github.com/repos/${cleanOwner}/${cleanRepo}/zipball`,
      `https://github.com/${cleanOwner}/${cleanRepo}/archive/refs/heads/main.zip`,
      `https://github.com/${cleanOwner}/${cleanRepo}/archive/refs/heads/master.zip`,
    ];

    let buffer = null;
    let lastError = null;
    const signal = AbortSignal.timeout(this.downloadTimeMs);

    for (const url of archiveUrls) {
      try {
        logger.info(`[GithubArchiveExtractor] Requesting repository zip from ${url}...`);
        const res = await fetch(url, {
          headers: url.includes('api.github.com') ? headers : { 'User-Agent': 'DevMind-OS-Engine' },
          redirect: 'follow',
          signal,
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          lastError = new Error(`Archive download HTTP ${res.status} (${res.statusText}) from ${url}: ${errText.substring(0, 100)}`);
          logger.warn(`[GithubArchiveExtractor] ${lastError.message}`);
          continue;
        }

        const downloadedBuffer = await readAtMost(res, this.maxDownloadBytes);

        if (downloadedBuffer.length > 0) {
          buffer = downloadedBuffer;
          logger.info(`[GithubArchiveExtractor] Downloaded archive buffer (${buffer.length} bytes) from ${url}`);
          break;
        }
      } catch (fetchErr) {
        lastError = new Error(`Fetch network error connecting to ${url}: ${fetchErr.message}`);
        logger.warn(`[GithubArchiveExtractor] ${lastError.message}`);
        // The other addresses lead to the same files, and the time for all of them is over.
        if (fetchErr.isTooLarge || signal.aborted) break;
      }
    }

    if (!buffer || buffer.length === 0) {
      throw lastError || new Error(`Failed to download repository archive for ${cleanOwner}/${cleanRepo} across all fallback endpoints.`);
    }

    const parentDir = path.dirname(destinationPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    const tempZipPath = path.join(parentDir, `${cleanOwner}_${cleanRepo}_archive_${Date.now()}.zip`);

    try {
      fs.writeFileSync(tempZipPath, buffer);

      // Clean target destination directory
      if (fs.existsSync(destinationPath)) {
        try {
          fs.rmSync(destinationPath, { recursive: true, force: true });
        } catch {}
      }
      fs.mkdirSync(destinationPath, { recursive: true });

      this.unpack(tempZipPath, destinationPath);

      // Check if wrapper folder was created (e.g. owner-repo-hash/)
      const entries = fs.readdirSync(destinationPath);
      if (entries.length === 1) {
        const singleChild = path.join(destinationPath, entries[0]);
        if (fs.statSync(singleChild).isDirectory()) {
          logger.info(`[GithubArchiveExtractor] Flattening wrapper directory ${entries[0]}...`);
          const innerEntries = fs.readdirSync(singleChild);
          for (const item of innerEntries) {
            const srcPath = path.join(singleChild, item);
            const destPath = path.join(destinationPath, item);
            fs.renameSync(srcPath, destPath);
          }
          fs.rmdirSync(singleChild);
        }
      }

      // Count extracted files
      let filesExtractedCount = 0;
      const countFiles = (dir) => {
        try {
          const files = fs.readdirSync(dir, { withFileTypes: true });
          for (const f of files) {
            if (f.isDirectory()) countFiles(path.join(dir, f.name));
            else if (f.isFile()) filesExtractedCount++;
          }
        } catch {}
      };
      countFiles(destinationPath);

      if (filesExtractedCount === 0) {
        throw new Error(`Archive extraction succeeded but zero source files were extracted.`);
      }

      const timeMs = Date.now() - startTime;
      logger.info(`[GithubArchiveExtractor] Successfully extracted ${filesExtractedCount} files into ${destinationPath} in ${timeMs}ms.`);

      return {
        extractedPath: destinationPath,
        filesExtractedCount,
        timeMs,
      };
    } finally {
      try {
        if (fs.existsSync(tempZipPath)) {
          fs.unlinkSync(tempZipPath);
        }
      } catch {}
    }
  }
}
