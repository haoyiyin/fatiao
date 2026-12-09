import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, access, unlink, rename } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = __dirname;
const manifestPath = join(__dirname, '..', '..', '..', 'apps/desktop/resources/plugins/voice-input/vendor/manifest.json');
const modelsBaseDir = join(__dirname, '..', '..', '..', 'apps/desktop/resources/plugins/voice-input/models/base');
const vendorTransformersDir = join(__dirname, '..', '..', '..', 'apps/desktop/resources/plugins/voice-input/vendor/transformers');

async function sha256(filePath) {
  const data = await readFile(filePath);
  return createHash('sha256').update(data).digest('hex');
}

async function downloadFile(url, destPath) {
  await mkdir(dirname(destPath), { recursive: true });
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${url}`);
  }
  const data = await response.arrayBuffer();
  const tmpPath = `${destPath}.tmp`;
  await writeFile(tmpPath, Buffer.from(data));
  await rename(tmpPath, destPath);
}

async function stageModelFile(entry, manifest, checkOnly) {
  const filePath = join(modelsBaseDir, entry.path);
  try {
    await access(filePath);
    const hash = await sha256(filePath);
    if (hash === entry.sha256) {
      console.log(`✓ ${entry.path} (cached)`);
      return;
    }
    if (checkOnly) {
      throw new Error(`hash mismatch: ${hash} != ${entry.sha256}`);
    }
    console.log(`⚠ ${entry.path} hash mismatch, redownloading...`);
  } catch (e) {
    if (checkOnly) {
      throw new Error('file missing');
    }
    // File doesn't exist, need to download
  }

  if (checkOnly) {
    throw new Error('file missing or hash mismatch');
  }

  // Try HF_ENDPOINT first, then fallback
  const hfEndpoint = process.env.HF_ENDPOINT || 'https://huggingface.co';
  const urls = [
    `${hfEndpoint}/${manifest.modelRepo}/resolve/${manifest.modelRevision}/${entry.path}`,
    `https://hf-mirror.com/${manifest.modelRepo}/resolve/${manifest.modelRevision}/${entry.path}`
  ];

  for (const url of urls) {
    try {
      await downloadFile(url, filePath);
      const hash = await sha256(filePath);
      if (hash === entry.sha256) {
        console.log(`✓ ${entry.path} (downloaded)`);
        return;
      }
      console.warn(`⚠ ${entry.path} downloaded but hash mismatch: ${hash} != ${entry.sha256}`);
    } catch (e) {
      console.warn(`⚠ Failed to download ${entry.path} from ${url}:`, e.message);
      continue;
    }
  }
  throw new Error(`Failed to download ${entry.path} from all mirrors`);
}

async function stageVendorFile(entry, checkOnly) {
  const filePath = join(vendorTransformersDir, entry.path);
  try {
    await access(filePath);
    const hash = await sha256(filePath);
    if (hash === entry.sha256) {
      console.log(`✓ ${entry.path} (cached)`);
      return;
    }
    if (checkOnly) {
      throw new Error(`hash mismatch: ${hash} != ${entry.sha256}`);
    }
    console.log(`⚠ ${entry.path} hash mismatch, redownloading...`);
  } catch (e) {
    if (checkOnly) {
      throw new Error('file missing');
    }
    // File doesn't exist, need to download
  }

  if (checkOnly) {
    throw new Error('file missing or hash mismatch');
  }

  // Try direct URL first, then fallback
  const urls = [
    entry.url,
    `https://unpkg.com/@huggingface/transformers@3.8.1/dist/${entry.path}`
  ];

  for (const url of urls) {
    try {
      await downloadFile(url, filePath);
      const hash = await sha256(filePath);
      if (hash === entry.sha256) {
        console.log(`✓ ${entry.path} (downloaded)`);
        return;
      }
      console.warn(`⚠ ${entry.path} downloaded but hash mismatch: ${hash} != ${entry.sha256}`);
    } catch (e) {
      console.warn(`⚠ Failed to download ${entry.path} from ${url}:`, e.message);
      continue;
    }
  }
  throw new Error(`Failed to download ${entry.path} from all sources`);
}

async function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');

  try {
    const manifestData = await readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestData);

    // Ensure directories exist
    await mkdir(modelsBaseDir, { recursive: true });
    await mkdir(vendorTransformersDir, { recursive: true });

    let errors = [];

    // Stage model files
    for (const entry of manifest.modelFiles) {
      try {
        await stageModelFile(entry, manifest, checkOnly);
      } catch (e) {
        if (checkOnly) {
          errors.push(`model ${entry.path}: ${e.message}`);
        } else {
          throw e;
        }
      }
    }

    // Stage vendor files
    for (const entry of manifest.vendorFiles) {
      try {
        await stageVendorFile(entry, checkOnly);
      } catch (e) {
        if (checkOnly) {
          errors.push(`vendor ${entry.path}: ${e.message}`);
        } else {
          throw e;
        }
      }
    }

    if (checkOnly && errors.length > 0) {
      console.error('❌ Verification failed:');
      errors.forEach(err => console.error(`  ${err}`));
      process.exit(1);
    }

    if (checkOnly) {
      console.log('✅ All files verified');
    }
  } catch (e) {
    console.error('❌ Error:', e.message);
    process.exit(1);
  }
}

main();
